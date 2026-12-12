"""Phase 0 check: does LiteAvatar produce believable French lipsync on this CPU?

    python scripts/check_avatar.py --wav data/french_sample.wav --out data/phase0.mp4

Prints per-stage timings so we know whether realtime streaming is viable.
"""

from __future__ import annotations

import argparse
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import numpy as np
import soundfile as sf

from app.avatar import LiteAvatarEngine, float_to_pcm16


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--wav", default="data/french_sample.wav")
    ap.add_argument("--out", default="data/phase0.mp4")
    ap.add_argument("--threads", type=int, default=4)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--no-video", action="store_true")
    args = ap.parse_args()

    # 엔진이 저장소 디렉터리로 chdir 하므로 경로를 먼저 절대화합니다.
    wav_path = Path(args.wav).resolve()
    out = Path(args.out).resolve()
    audio, sr = sf.read(wav_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    assert sr == 16000, f"expected 16k mono, got {sr}"
    print(f"audio: {len(audio) / sr:.2f}s @ {sr}Hz")

    t0 = time.time()
    engine = LiteAvatarEngine(device=args.device)
    print(f"engine init: {time.time() - t0:.2f}s  device={engine.device}")
    print(f"  audio2mouth: {engine.audio2mouth_init_s:.2f}s")
    print(f"  face model : {engine.face_init_s:.2f}s")
    print(f"  face_box   : {engine.face_box}")
    print(f"  source     : {engine.frame_hw[1]}x{engine.frame_hw[0]}")
    print(f"  crop       : {engine.view_box} (top, left, h, w)")
    print(f"  bg frames  : {engine.bg_frame_count}")

    params = engine.params_from_pcm(float_to_pcm16(audio))
    dur = len(params) / engine.fps
    print(f"params: {len(params)} frames ({dur:.2f}s) in {engine.timings['params_ms']:.0f}ms")

    frames = engine.render(params, threads=args.threads)
    t = engine.timings
    print(
        f"render: {t['render_ms']:.0f}ms total, "
        f"{t['render_ms_per_frame']:.1f}ms/frame @ {args.threads} threads"
    )
    realtime_factor = dur / (t["render_ms"] / 1000)
    print(f"realtime factor: {realtime_factor:.1f}x")

    if args.no_video:
        return

    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as tmp:
        for i, frame in enumerate(frames):
            import cv2

            cv2.imwrite(str(Path(tmp) / f"{i + 1:05d}.jpg"), engine.crop_frame(frame))
        subprocess.run(
            ["ffmpeg", "-y", "-loglevel", "error", "-r", "30", "-i", f"{tmp}/%05d.jpg",
             "-i", str(wav_path), "-c:v", "libx264", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-shortest", str(out)],
            check=True,
        )
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
