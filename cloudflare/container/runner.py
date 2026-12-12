"""Cloudflare Container 안에서 도는 얇은 러너.

하는 일은 네 가지뿐입니다.
  1. WORKER_URL 이 살아있는지 확인 (이미 세션이 있으면 아무것도 하지 않음)
  2. Colab CLI 자격증명을 파일로 복원
  3. `colab run --gpu T4 --keep boot.py` 실행
  4. 최근 로그를 HTTP /_status 로 노출 (Worker 의 "깨우는 중" 화면이 읽음)

일단 터널이 Worker KV 에 등록되면 이 프로세스는 스스로 종료합니다.
컨테이너가 세션 내내 살 필요가 없어서 비용이 사실상 0 에 가깝습니다.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
import urllib.request
from collections import deque
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("PORT", "8080"))
WORKER_URL = os.environ.get("WORKER_URL", "").rstrip("/")
ADMIN_TOKEN = os.environ.get("WORKER_ADMIN_TOKEN", "")
GPU = os.environ.get("COLAB_GPU", "T4")
BOOT = os.environ.get("BOOT_SCRIPT", "/app/boot.py")
LAUNCH_ONLY = os.environ.get("LAUNCH_ONLY") == "1"

LOGS: deque[str] = deque(maxlen=200)
STATE = {"phase": "starting", "detail": "", "started_at": time.time()}
LOCK = threading.Lock()


def log(line: str) -> None:
    line = line.rstrip()
    if not line:
        return
    with LOCK:
        LOGS.append(line)
    print(line, flush=True)


def set_phase(phase: str, detail: str = "") -> None:
    with LOCK:
        STATE["phase"] = phase
        STATE["detail"] = detail


def worker_status() -> dict | None:
    if not WORKER_URL:
        return None
    try:
        with urllib.request.urlopen(f"{WORKER_URL}/healthz", timeout=8) as resp:
            return json.loads(resp.read())
    except Exception:  # noqa: BLE001
        return None


def already_alive() -> bool:
    status = worker_status()
    return bool(status and status.get("alive"))


def write_credentials() -> None:
    raw = os.environ.get("COLAB_TOKEN_JSON", "")
    if not raw:
        raise SystemExit("COLAB_TOKEN_JSON 이 없습니다. 로컬 `colab auth login` 결과를 넣으세요.")
    path = os.path.expanduser("~/.config/colab-cli/token.json")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(raw)
    os.chmod(path, 0o600)
    log(f"자격증명 복원: {path}")


def run_cli() -> int:
    cmd = [
        "colab", "run",
        "--gpu", GPU,
        "--keep",
        "-s", os.environ.get("COLAB_SESSION", "camille"),
        BOOT,
    ]
    log(f"$ {' '.join(cmd)}")
    set_phase("colab_booting", "GPU 런타임 할당 중")

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
        env={**os.environ},
    )
    assert proc.stdout is not None
    for line in proc.stdout:
        log(line)
        lower = line.lower()
        if "assign" in lower or "allocat" in lower:
            set_phase("colab_booting", "가상머신 할당 중")
        elif "install" in lower or "pip" in lower:
            set_phase("colab_setup", "의존성 설치 중")
        elif "tunnel" in lower or "trycloudflare" in lower:
            set_phase("tunnel", "터널 생성 중")
        elif "등록" in line or "register" in lower:
            set_phase("registered", "Worker 등록 완료")
    return proc.wait()


def watch_registration(timeout: float = 900) -> bool:
    """Worker 가 살아있다고 답할 때까지 기다립니다."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if already_alive():
            return True
        time.sleep(5)
    return False


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # noqa: ANN002 - BaseHTTPRequestHandler signature
        return

    def do_GET(self):  # noqa: N802
        if self.path.startswith("/_status"):
            with LOCK:
                payload = {
                    **STATE,
                    "logs": list(LOGS)[-40:],
                    "elapsed_sec": round(time.time() - STATE["started_at"], 1),
                }
            body = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("content-type", "application/json; charset=utf-8")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.end_headers()

    def do_POST(self):  # noqa: N802
        # Worker 가 기동을 지시할 때 사용
        if self.path.startswith("/_launch"):
            threading.Thread(target=launch, daemon=True).start()
            self.send_response(202)
            self.end_headers()
            return
        self.send_response(404)
        self.end_headers()


def launch() -> None:
    if STATE["phase"] not in ("starting", "idle"):
        log(f"이미 진행 중: {STATE['phase']}")
        return
    try:
        if already_alive():
            set_phase("registered", "이미 살아있는 세션")
            return
        write_credentials()
        code = run_cli()
        log(f"colab run 종료 코드 {code}")
        if watch_registration():
            set_phase("registered", "세션 등록 확인")
            log("등록 확인 완료. 컨테이너를 종료합니다.")
            time.sleep(2)
            os._exit(0)
        set_phase("failed", "등록되지 않음")
    except Exception as exc:  # noqa: BLE001
        set_phase("failed", f"{type(exc).__name__}: {exc}")
        log(f"실패: {exc}")


def main() -> None:
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log(f"러너 대기 (port {PORT}, gpu {GPU})")

    if LAUNCH_ONLY:
        time.sleep(3600)
        return

    launch()
    # 기동이 끝나지 않았으면 상태 조회를 위해 살아 있는다.
    while True:
        time.sleep(60)


if __name__ == "__main__":
    main()
