"""Run the French tutor on a Colab GPU and print a public URL.

Colab 셀에서:

    !python colab/run_colab.py

하는 일
  1. lite-avatar 를 clone (없을 때만) 하고 패치
  2. 모델 가중치를 내려받고 sample avatar 압축을 품
  3. uvicorn 을 띄우고 cloudflared 로 공개 URL 을 만든다
  4. URL 을 출력하고 계속 살아 있는다

가중치를 Google Drive 에 캐시하려면:

    !python colab/run_colab.py --cache-dir /content/drive/MyDrive/french-tutor

세션이 끊기면 다시 실행하면 됩니다. URL 은 매번 바뀝니다.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.request
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
LITE = ROOT / "lite-avatar"

REPO_URL = "https://github.com/HumanAIGC/lite-avatar.git"
MS_BASE = (
    "https://modelscope.cn/models/HumanAIGC-Engineering/LiteAvatarGallery/resolve/master/"
    "lite_avatar_weights/"
)
PARA_DIR = LITE / "weights" / "speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch"

WEIGHTS = [
    ("model_1.onnx", LITE / "weights" / "model_1.onnx"),
    ("model.pb", PARA_DIR / "model.pb"),
]


def log(msg: str) -> None:
    print(f"[colab] {msg}", flush=True)


def ensure_repo() -> None:
    if (LITE / "lite_avatar.py").exists():
        log("lite-avatar 이미 있음")
    else:
        log("lite-avatar clone")
        subprocess.run(["git", "clone", "--depth", "1", REPO_URL, str(LITE)], check=True)
    subprocess.run(
        [sys.executable, str(ROOT / "scripts" / "patch_lite_avatar.py"), "--repo", str(LITE)],
        check=True,
    )


def download(url: str, dest: Path) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url) as resp, open(tmp, "wb") as fh:
        total = int(resp.headers.get("Content-Length") or 0)
        done = 0
        last = 0.0
        while True:
            chunk = resp.read(1 << 20)
            if not chunk:
                break
            fh.write(chunk)
            done += len(chunk)
            now = time.time()
            if now - last > 3:
                last = now
                if total:
                    log(f"  {dest.name} {done / 1e6:.0f}/{total / 1e6:.0f} MB")
                else:
                    log(f"  {dest.name} {done / 1e6:.0f} MB")
    tmp.replace(dest)


def ensure_weights(cache_dir: Path | None) -> None:
    for name, dest in WEIGHTS:
        sized = dest.exists() and dest.stat().st_size > 1_000_000
        if sized:
            log(f"{name} 이미 있음")
            continue
        cached = cache_dir / name if cache_dir else None
        if cached and cached.exists() and cached.stat().st_size > 1_000_000:
            log(f"{name} 캐시에서 복사")
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(cached, dest)
            continue
        log(f"{name} 다운로드")
        download(MS_BASE + name, dest)
        if cache_dir:
            cache_dir.mkdir(parents=True, exist_ok=True)
            shutil.copy2(dest, cache_dir / name)

    sample = LITE / "data" / "sample_data.zip"
    preload = LITE / "data" / "sample_data" / "preload"
    if not preload.exists() and sample.exists():
        log("sample avatar 압축 풀기")
        with zipfile.ZipFile(sample) as zf:
            zf.extractall(LITE / "data" / "sample_data")


def write_env() -> None:
    env_path = ROOT / ".env"
    if env_path.exists():
        log(".env 이미 있음")
        return
    key = os.environ.get("OPENAI_API_KEY", "")
    if not key:
        log("경고: OPENAI_API_KEY 가 없습니다. Colab 에서 먼저 설정하세요:")
        log('  import os; os.environ["OPENAI_API_KEY"] = "sk-..."')
    lines = [
        f"OPENAI_API_KEY={key}",
        "OPENAI_MODEL=gpt-4.1-mini",
        "OPENAI_TTS_MODEL=gpt-4o-mini-tts",
        "OPENAI_TTS_VOICE=coral",
        "OPENAI_ASR_MODEL=gpt-4o-transcribe",
        "LEVEL=A2",
        "CORRECTION_STYLE=after",
        "REPLY_MAX_SENTENCES=3",
        "SESSION_MINUTES=10",
        "FPS=30",
        "AVATAR_DEVICE=auto",
        "RENDER_THREADS=4",
        "TORCH_THREADS=8",
        "DISPLAY_WIDTH=480",
        "FRAME_QUALITY=82",
        "HOST=0.0.0.0",
        "PORT=8000",
    ]
    env_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    log(f".env 작성 ({env_path})")


def start_server(port: int) -> None:
    import uvicorn

    def run() -> None:
        uvicorn.run("app.server:app", host="127.0.0.1", port=port, log_level="warning")

    threading.Thread(target=run, daemon=True).start()
    for _ in range(60):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/api/status", timeout=2).read()
            log("서버 응답 확인")
            return
        except Exception:  # noqa: BLE001
            time.sleep(1)
    log("경고: 서버가 아직 응답하지 않습니다 (계속 진행)")


def start_tunnel(port: int) -> tuple[subprocess.Popen, str]:
    binp = Path("/tmp/cloudflared")
    if not binp.exists():
        log("cloudflared 내려받기")
        urllib.request.urlretrieve(
            "https://github.com/cloudflare/cloudflared/releases/latest/download/"
            "cloudflared-linux-amd64",
            binp,
        )
        binp.chmod(0o755)

    proc = subprocess.Popen(
        [str(binp), "tunnel", "--url", f"http://127.0.0.1:{port}", "--no-autoupdate"],
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )

    pattern = re.compile(r"https://[a-z0-9-]+\.trycloudflare\.com")
    deadline = time.time() + 60
    while time.time() < deadline:
        line = proc.stdout.readline() if proc.stdout else ""
        if not line:
            time.sleep(0.2)
            continue
        found = pattern.search(line)
        if found:
            url = found.group(0)
            print("\n" + "=" * 60, flush=True)
            print(f"  터널:  {url}", flush=True)
            print("=" * 60 + "\n", flush=True)
            threading.Thread(target=_drain, args=(proc,), daemon=True).start()
            return proc, url
    raise RuntimeError("cloudflared URL 을 얻지 못했습니다. 잠시 후 다시 실행해 보세요.")


def register(worker_url: str, token: str, backend: str) -> None:
    """Worker 의 KV 에 이번 세션의 터널 URL 을 등록합니다."""
    body = json.dumps({"url": backend}).encode()
    req = urllib.request.Request(
        worker_url.rstrip("/") + "/admin/backend",
        data=body,
        method="POST",
        headers={"content-type": "application/json", "x-admin-token": token},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        payload = resp.read().decode()[:200]
    log(f"Worker 등록 완료 ({resp.status}) {payload}")


def keep_registered(worker_url: str, token: str, backend: str, every: int = 600) -> None:
    """세션이 길어져도 등록이 유실되지 않게 주기적으로 다시 등록합니다."""
    while True:
        time.sleep(every)
        try:
            register(worker_url, token, backend)
        except Exception as exc:  # noqa: BLE001
            log(f"재등록 실패: {exc}")


def _drain(proc: subprocess.Popen) -> None:
    if not proc.stdout:
        return
    for line in proc.stdout:
        if "ERR" in line or "error" in line.lower():
            print(f"[tunnel] {line.rstrip()}", flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8000)
    ap.add_argument("--cache-dir", default=None, help="가중치 캐시 경로 (Google Drive 등)")
    ap.add_argument("--no-tunnel", action="store_true")
    ap.add_argument(
        "--register",
        default=None,
        metavar="WORKER_URL",
        help="이 터널을 등록할 Cloudflare Worker 주소 (예: https://french-tutor.me.workers.dev)",
    )
    ap.add_argument(
        "--admin-token",
        default=None,
        help="Worker 의 ADMIN_TOKEN. 생략하면 환경변수 WORKER_ADMIN_TOKEN 을 씁니다",
    )
    args = ap.parse_args()

    if not Path("/content").exists():
        log("경고: /content 가 없습니다. Colab 이 아닌 환경으로 보입니다.")

    ensure_repo()
    ensure_weights(Path(args.cache_dir) if args.cache_dir else None)
    write_env()
    start_server(args.port)

    if args.no_tunnel:
        log(f"터널 생략. 로컬 http://127.0.0.1:{args.port}")
        return

    _proc, url = start_tunnel(args.port)

    if args.register:
        token = args.admin_token or os.environ.get("WORKER_ADMIN_TOKEN", "")
        if not token:
            log("경고: ADMIN_TOKEN 이 없어 등록을 건너뜁니다 (--admin-token 또는 WORKER_ADMIN_TOKEN)")
        else:
            try:
                register(args.register, token, url)
                log(f"고정 주소로 접속: {args.register.rstrip('/')}")
                threading.Thread(
                    target=keep_registered,
                    args=(args.register, token, url),
                    daemon=True,
                ).start()
            except Exception as exc:  # noqa: BLE001
                log(f"등록 실패: {exc}")

    log("실행 중. 이 셀을 멈추면 서버와 터널이 함께 종료됩니다.")
    try:
        while True:
            time.sleep(30)
    except KeyboardInterrupt:
        log("종료")


if __name__ == "__main__":
    main()
