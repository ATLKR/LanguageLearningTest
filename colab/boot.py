"""Colab 런타임 안에서 실행되는 부트스트랩. `colab run` 의 인자로 넘어갑니다.

중요한 설계: 서버를 **떼어내서(detach)** 띄우고, Worker 등록이 확인되면 이
스크립트는 종료합니다. 그래야 `colab run` 이 끝나고 Cloudflare Container 가
잠들 수 있습니다. 세션은 `--keep` 덕분에 계속 살아 있습니다.

필요한 환경변수 (컨테이너 → colab run → 커널로 전달됨)
  WORKER_URL          Worker 주소. 번들 다운로드와 등록에 모두 사용
  WORKER_ADMIN_TOKEN  등록 토큰
  OPENAI_API_KEY      OpenAI 키
"""

from __future__ import annotations

import json
import os
import sys
import time
import urllib.request
import zipfile
from pathlib import Path

WORK = Path("/content/camille")
WORKER = os.environ.get("WORKER_URL", "").rstrip("/")


def log(msg: str) -> None:
    print(f"[boot] {msg}", flush=True)


def fetch_bundle() -> Path:
    if (WORK / "app" / "server.py").exists():
        return WORK
    if not WORKER:
        raise SystemExit("WORKER_URL 이 없어 번들을 받을 수 없습니다.")
    WORK.mkdir(parents=True, exist_ok=True)
    zip_path = WORK / "bundle.zip"
    log(f"번들 다운로드 {WORKER}/bundle.zip")
    with urllib.request.urlopen(f"{WORKER}/bundle.zip", timeout=120) as resp:
        zip_path.write_bytes(resp.read())
    with zipfile.ZipFile(zip_path) as zf:
        zf.extractall(WORK)
    log(f"압축 해제 완료: {WORK}")
    return WORK


def install_deps(project: Path) -> None:
    marker = project / ".deps-installed"
    if marker.exists():
        log("의존성 이미 설치됨")
        return
    import subprocess

    log("의존성 설치 (torch/onnxruntime 은 Colab 것을 그대로 씁니다)")
    subprocess.run(
        [sys.executable, "-m", "pip", "install", "-q", "-r", str(project / "requirements-colab.txt")],
        check=True,
    )
    marker.write_text("ok", encoding="utf-8")


def launch(project: Path) -> None:
    import subprocess

    log_path = project / "serve.log"
    cmd = [
        sys.executable,
        str(project / "colab" / "run_colab.py"),
        "--cache-dir", "/content/model-cache",
    ]
    if WORKER:
        cmd += ["--register", WORKER]

    env = {**os.environ, "PYTHONUNBUFFERED": "1", "AVATAR_DEVICE": "auto"}
    log(f"서버 분리 실행: {' '.join(cmd)}")
    with open(log_path, "ab") as logf:
        subprocess.Popen(
            cmd,
            cwd=str(project),
            stdout=logf,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            env=env,
        )


def wait_registered(timeout: float = 1500) -> bool:
    if not WORKER:
        return False
    deadline = time.time() + timeout
    last = ""
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(f"{WORKER}/healthz", timeout=8) as resp:
                status = json.loads(resp.read())
            if status.get("alive"):
                log(f"등록 확인: {status.get('backend')}")
                return True
            last = str(status.get("last_wake") or "")
        except Exception as exc:  # noqa: BLE001
            last = f"{type(exc).__name__}"
        time.sleep(10)
    log(f"등록 확인 실패 (마지막 상태 {last})")
    return False


def main() -> None:
    project = fetch_bundle()
    install_deps(project)
    launch(project)
    ok = wait_registered()
    print("BOOTSTRAP_OK" if ok else "BOOTSTRAP_PENDING", flush=True)


if __name__ == "__main__":
    main()
