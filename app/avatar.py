"""LiteAvatar engine wrapper.

The upstream repo (HumanAIGC/lite-avatar) is a script collection with hardcoded
relative model paths, so this wrapper chdirs into the repo once and drives the
per-frame primitives directly instead of the offline `handle()` loop.

Pipeline:
    float32 audio @16k
      -> Paraformer encoder hidden states (torch)
      -> weights/model_1.onnx  -> 32 mouth params @30fps   (CPU: ~5 ms/frame)
      -> data_dir/net_decode.pt -> 384x384 mouth patch     (the expensive step)
      -> blended into data_dir/bg_video.mp4 frame

Device note
-----------
The ONNX mouth-parameter model stays on CPU on purpose: it costs ~5 ms/frame,
which fits the 33 ms budget, and it avoids requiring onnxruntime-gpu. Only the
torch decoder is moved to CUDA, so `LiteAvatarEngine(device="auto")` is enough.
"""

from __future__ import annotations

import os
import sys
import time
from pathlib import Path
from typing import Iterable

import numpy as np

REPO_DIR = Path(__file__).resolve().parent.parent / "lite-avatar"
DEFAULT_DATA_DIR = REPO_DIR / "data" / "sample_data" / "preload"


def float_to_pcm16(audio: np.ndarray) -> bytes:
    """float32 in [-1, 1] -> little-endian int16 bytes."""
    clipped = np.clip(audio, -1.0, 1.0)
    return (clipped * 32767.0).astype(np.int16).tobytes()


def resolve_device(device: str) -> str:
    if device != "auto":
        return device
    import torch

    return "cuda" if torch.cuda.is_available() else "cpu"


class LiteAvatarEngine:
    def __init__(
        self,
        data_dir: str | os.PathLike[str] = DEFAULT_DATA_DIR,
        fps: int = 30,
        bg_frames: int = 150,
        torch_threads: int = 8,
        device: str = "auto",
        sway: bool = True,
        aspect: float = 0.75,
        face_scale: float = 2.2,
    ) -> None:
        self.data_dir = Path(data_dir).resolve()
        if not self.data_dir.joinpath("net_decode.pt").exists():
            raise FileNotFoundError(
                f"{self.data_dir} 가 LiteAvatar 아바타 데이터가 아닙니다 "
                "(net_decode.pt 없음). data/sample_data.zip 을 풀었는지 확인하세요."
            )

        import torch

        self.device = resolve_device(device)
        if self.device == "cpu":
            torch.set_num_threads(torch_threads)

        # upstream uses "./weights/..." at import time
        os.chdir(REPO_DIR)
        if str(REPO_DIR) not in sys.path:
            sys.path.insert(0, str(REPO_DIR))

        from lite_avatar import liteAvatar  # noqa: E402

        t0 = time.time()
        # generate_offline=False skips the offline thread pool; we drive frames.
        # use_gpu=False keeps the ONNX mouth model on CPU; the torch device is
        # overridden right after, before the models are loaded.
        self._av = liteAvatar(data_dir=str(self.data_dir), fps=fps, generate_offline=False)
        self._av.device = self.device
        self.audio2mouth_init_s = time.time() - t0

        t0 = time.time()
        self._av.load_dynamic_model(str(self.data_dir))
        self.face_init_s = time.time() - t0

        self.fps = fps
        self.sway = sway
        self.bg_frame_count = self._av.bg_video_frame_count
        self.neutral_params = self._av.get_idle_param()

        y1, y2, x1, x2 = self._av.y1, self._av.y2, self._av.x1, self._av.x2
        self.face_box = {"y1": y1, "y2": y2, "x1": x1, "x2": x2}

        frame_h, frame_w = self._av.bg_data_list[0].shape[:2]
        self.frame_hw = (frame_h, frame_w)
        self.view_box = self._compute_view_box(aspect, face_scale)

        self._last_timings: dict[str, float] = {}

    # ---- crop -----------------------------------------------------------
    def _compute_view_box(self, aspect: float, face_scale: float) -> tuple[int, int, int, int]:
        """Face-centered crop so the mouth lands mid-screen at a usable size.

        The sample avatar is a 890x1920 full-body shot with the face in the top
        sixth. Rendering that as-is puts the mouth on a few dozen pixels.
        """
        fb = self.face_box
        face_h = fb["y2"] - fb["y1"]
        face_w = fb["x2"] - fb["x1"]

        crop_h = int(face_h * face_scale)
        crop_w = int(crop_h * aspect)
        if crop_w < face_w * 1.15:
            crop_w = int(face_w * 1.15)
            crop_h = int(crop_w / aspect)

        cx = (fb["x1"] + fb["x2"]) // 2
        cy = (fb["y1"] + fb["y2"]) // 2

        # 머리 위 여백을 조금 더 두고, 입은 화면 중앙보다 살짝 위에
        top = cy - int(crop_h * 0.44)
        left = cx - crop_w // 2

        h, w = self.frame_hw
        crop_h = min(crop_h, h)
        crop_w = min(crop_w, w)
        # yuv420p (libx264) 은 짝수 폭·높이를 요구합니다
        crop_h -= crop_h % 2
        crop_w -= crop_w % 2
        top = max(0, min(top, h - crop_h))
        left = max(0, min(left, w - crop_w))
        return top, left, crop_h, crop_w

    def crop_frame(self, frame: np.ndarray) -> np.ndarray:
        top, left, h, w = self.view_box
        return frame[top : top + h, left : left + w]

    # ---- audio -> mouth parameters -------------------------------------
    def params_from_pcm(self, pcm16: bytes) -> list[dict[str, float]]:
        t0 = time.time()
        params = self._av.audio2param(pcm16)
        self._last_timings["params_ms"] = (time.time() - t0) * 1000
        return params

    def params_from_audio(self, audio: np.ndarray) -> list[dict[str, float]]:
        return self.params_from_pcm(float_to_pcm16(audio))

    # ---- mouth parameters -> frames ------------------------------------
    def _bg_index(self, frame_idx: int) -> int:
        if not self.sway:
            return 0
        n = self.bg_frame_count
        cycle = int(frame_idx / n)
        pos = frame_idx % n
        return pos if cycle % 2 == 0 else n - 1 - pos

    def frame(self, params: dict[str, float], frame_idx: int) -> np.ndarray:
        import torch

        bg_id = self._bg_index(frame_idx)
        with torch.inference_mode():
            mouth = self._av.param2img(params, bg_id)
            full, _ = self._av.merge_mouth_to_bg(mouth, bg_id)
        return full

    def idle_frame(self, frame_idx: int = 0) -> np.ndarray:
        return self.frame(self.neutral_params, frame_idx)

    def render(
        self,
        params: list[dict[str, float]],
        start_index: int = 0,
        threads: int = 4,
    ) -> list[np.ndarray]:
        """Render a whole utterance.

        On CUDA, sequential wins: the GPU is already saturated and extra threads
        only thrash the allocator. On CPU, threads help because net_decode
        releases the GIL inside torch kernels.
        """
        from concurrent.futures import ThreadPoolExecutor

        t0 = time.time()
        workers = 1 if self.device == "cuda" else max(1, threads)
        if workers == 1:
            frames = [self.frame(p, start_index + i) for i, p in enumerate(params)]
        else:
            with ThreadPoolExecutor(max_workers=workers) as pool:
                frames = list(
                    pool.map(
                        lambda pair: self.frame(pair[1], start_index + pair[0]),
                        enumerate(params),
                    )
                )
        self._last_timings["render_ms"] = (time.time() - t0) * 1000
        if params:
            self._last_timings["render_ms_per_frame"] = (
                self._last_timings["render_ms"] / len(params)
            )
        return frames

    @property
    def timings(self) -> dict[str, float]:
        return dict(self._last_timings)

    def iter_rendered(
        self, params: Iterable[dict[str, float]], start_index: int = 0, threads: int = 4
    ):
        """Yield frames in order while rendering with a thread pool."""
        from concurrent.futures import ThreadPoolExecutor

        params = list(params)
        workers = 1 if self.device == "cuda" else max(1, threads)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [
                pool.submit(self.frame, p, start_index + i) for i, p in enumerate(params)
            ]
            for fut in futures:
                yield fut.result()
