// Only these fixed cells run on an app-owned runtime. Audio travels in metadata.
const setup = String.raw`
import hashlib, json, subprocess, sys, tempfile, venv
from pathlib import Path
from IPython.display import display

def phase(name):
    display({"application/json": {"phase": name}}, raw=True)

root = Path(tempfile.mkdtemp(prefix="tutor-", dir="/content"))
def checkout(repo, commit, dest):
    def git(*args):
        return subprocess.check_output(["git", "-C", str(dest), *args], timeout=90, text=True)
    dest.mkdir(exist_ok=True)
    git("init", "-q")
    git("fetch", "--depth=1", "https://github.com/" + repo + ".git", commit)
    if git("rev-parse", "FETCH_HEAD").strip() != commit:
        raise ValueError("Unexpected source revision")
    git("checkout", "-q", "--detach", commit)

phase("app")
checkout("ATLKR/LanguageLearningTest", "7adf6534a93db573776d4b6382c270c54802b88f", root)
phase("avatar")
checkout("HumanAIGC/lite-avatar", "5b7ec850945e03d56fb290b05fb68440c359fa86", root / "lite-avatar")

# Reuse Colab's pip and CUDA build without requiring the optional ensurepip module.
phase("venv")
venv.create(root / ".env-gpu", with_pip=False, symlinks=True, system_site_packages=True)
python = str(root / ".env-gpu/bin/python")
deps = (root / "requirements-colab.txt").read_text().split("fastapi==")[0]
packages = [line.strip() for line in deps.splitlines() if line.strip() and not line.startswith("#")]
phase("pip")
subprocess.run([sys.executable, "-m", "pip", "--python", python, "install", "-q", *packages, "onnxruntime==1.20.1", "oss2==2.19.1",
                "torch-complex==0.4.4", "humanfriendly", "h5py"], check=True, timeout=240)
`;

const load = String.raw`
phase("patch")
sys.path.insert(0, str(root))
from colab.run_colab import WEIGHTS, ensure_repo, ensure_weights
ensure_repo()
phase("weights")
ensure_weights(None)
# ModelScope HumanAIGC-Engineering/LiteAvatarGallery, lite_avatar_weights manifest.
expected = {
    "model.pb": "5bba782a5e9196166233b9ab12ba04cadff9ef9212b4ff6153ed9290ff679025",
    "model_1.onnx": "312f0213a23a1c17ecb66f9edf8413b8ef193c0d4d2f5f9dd6714a178492c34c",
}
phase("digest")
for name, path in WEIGHTS:
    with path.open("rb") as model:
        if hashlib.file_digest(model, "sha256").hexdigest() != expected[name]:
            raise ValueError("Model integrity check failed")

phase("cuda")
worker = r'''
import base64, json, sys
output = sys.stdout
sys.stdout = sys.stderr
import cv2, numpy as np, torch
from scipy.signal import resample_poly
from app.avatar import LiteAvatarEngine

if not torch.cuda.is_available():
    raise RuntimeError("GPU unavailable")

def jpeg(frame):
    image = cv2.resize(engine.crop_frame(frame), (360, 480), interpolation=cv2.INTER_AREA)
    cv2.putText(image, "AI", (12, 26), cv2.FONT_HERSHEY_SIMPLEX, .55, (255,255,255), 2)
    ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 80])
    if not ok:
        raise RuntimeError("JPEG failed")
    return base64.b64encode(encoded).decode("ascii")

with torch.inference_mode():
    engine = LiteAvatarEngine(fps=15, device="cuda")
    engine.params_from_pcm(bytes(32000))
    idle = jpeg(engine.idle_frame())
    torch.cuda.synchronize()
    if engine.device != "cuda" or torch.cuda.memory_allocated() == 0:
        raise RuntimeError("CUDA model unavailable")
    print(idle, file=output, flush=True)
    index = 0
    for line in sys.stdin:
        packet = json.loads(line)
        samples = np.frombuffer(base64.b64decode(packet["pcm"], validate=True), dtype="<i2")
        rate = packet["rate"]
        count = (len(samples) * 15 + rate - 1) // rate
        audio = np.pad(samples.astype(np.float32) / 32768, (0, rate - len(samples)))
        if rate == 24000:
            audio = resample_poly(audio, 2, 3)
        poses = engine.params_from_audio(audio)
        frames = []
        for pose in poses[:count]:
            frames.append(jpeg(engine.frame(pose, 2 * index)))
            index += 1
        print(json.dumps(frames), file=output, flush=True)
'''
avatar = subprocess.Popen([python, "-u", "-c", worker], cwd=root, text=True,
                          stdin=subprocess.PIPE, stdout=subprocess.PIPE)
idle = avatar.stdout.readline().strip()
if not idle.startswith("/9j/"):
    raise RuntimeError("GPU initialization failed")
display({"application/json": {"idle": idle}}, raw=True)
`;

const draw = String.raw`
packet = get_ipython().kernel.get_parent("shell")["metadata"]["avatar"]
print(json.dumps(packet), file=avatar.stdin, flush=True)
display({"application/json": {"frames": json.loads(avatar.stdout.readline())}}, raw=True)
`;

export async function openRenderer(connectionInfo, status) {
  const url = new URL(connectionInfo.url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      typeof connectionInfo.token !== "string" || !connectionInfo.token) throw Error("Colab 연결 정보 오류");
  const api = url.href.replace(/\/$/, "") + "/api/kernels";
  const auth = { "X-Colab-Runtime-Proxy-Token": connectionInfo.token };
  status("Colab 커널 시작 중");
  const created = await fetch(api, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(60000),
    headers: { ...auth, "Content-Type": "application/json" }, body: "{}",
  });
  if (created.status !== 201) throw Error("Colab 커널 시작 실패 (" + created.status + ")");
  const { id } = await created.json();
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw Error("Colab 커널 ID 오류");
  const session = crypto.randomUUID();
  const upgraded = await fetch(api + "/" + id + "/channels?session_id=" + session, {
    headers: { ...auth, Upgrade: "websocket" }, redirect: "manual", signal: AbortSignal.timeout(30000),
  });
  const ws = upgraded.webSocket;
  if (!ws || upgraded.status !== 101) throw Error("Colab 커널 연결 실패 (" + upgraded.status + ")");
  let pending, closed = false;
  const phases = {
    app: "튜터 코드 다운로드", avatar: "LiteAvatar 다운로드", venv: "Python 환경 구성",
    pip: "패키지 설치", patch: "LiteAvatar 초기화", weights: "모델 다운로드",
    digest: "모델 무결성 확인", cuda: "GPU 모델 로드",
  };
  function close(reason = "Colab 연결 종료") {
    if (closed) return;
    closed = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(Error(reason));
      pending = null;
    }
    if (ws.readyState === 1) ws.close(1000);
  }
  ws.addEventListener("close", () => close());
  ws.addEventListener("error", () => close("Colab 통신 오류"));
  ws.addEventListener("message", ({ data }) => {
    if (!pending || typeof data !== "string") return;
    let msg;
    try { msg = JSON.parse(data); } catch { return close("Colab 응답 형식 오류"); }
    if (msg?.parent_header?.msg_id !== pending.id) return;
    const kind = msg.header?.msg_type;
    if (kind === "error" || (kind === "execute_reply" && msg.content?.status !== "ok")) {
      const name = msg.content?.ename;
      return close(pending.label + " 실패" + (/^[A-Za-z]{1,50}Error$/.test(name) ? " (" + name + ")" : ""));
    }
    if (kind === "display_data") {
      pending.result = msg.content?.data?.["application/json"];
      const phase = pending.result?.phase;
      if (Object.hasOwn(phases, phase)) {
        pending.label = "Colab " + phases[phase];
        status(pending.label + " 중");
      }
    }
    if (kind === "execute_reply") pending.replied = true;
    if (kind === "status" && msg.content?.execution_state === "idle") pending.idle = true;
    if (pending.replied && pending.idle) {
      clearTimeout(pending.timer);
      pending.resolve(pending.result);
      pending = null;
    }
  });
  ws.accept();
  function execute(code, metadata, label, timeout) {
    if (closed || pending) throw Error("Colab 커널 사용 불가");
    return new Promise((resolve, reject) => {
      const id = crypto.randomUUID();
      const timer = setTimeout(() => close(label + " 시간 초과"), timeout);
      pending = { id, timer, resolve, reject, label };
      try {
        ws.send(JSON.stringify({
          channel: "shell", parent_header: {}, metadata, buffers: [],
          header: { msg_type: "execute_request", msg_id: id, username: "tutor", session,
                    date: new Date().toISOString(), version: "5.3" },
          content: { code, silent: false, store_history: false, user_expressions: {},
                     allow_stdin: false, stop_on_error: true },
        }));
      } catch { close("Colab 전송 실패"); }
    });
  }
  status("아바타 실행 환경 준비 중");
  await execute(setup, {}, "Colab 아바타 설치", 360000);
  status("AI 얼굴 모델을 검증하고 GPU에 불러오는 중");
  const idle = (await execute(load, {}, "GPU 로드", 360000))?.idle;
  if (typeof idle !== "string" || !idle.startsWith("/9j/") || idle.length > 500000) {
    close();
    throw Error("Colab GPU 준비 응답 오류");
  }
  return {
    idle,
    close,
    async render(pcm, rate) {
      if (![16000, 24000].includes(rate) || typeof pcm !== "string" || !pcm ||
          pcm.length > 64000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) throw Error("PCM 형식 오류");
      const bytes = atob(pcm).length;
      if (bytes % 2 || bytes > rate * 2) throw Error("PCM 길이 오류");
      const result = await execute(draw, { avatar: { pcm, rate } }, "입 모양 생성", 30000);
      const frames = result?.frames;
      if (!Array.isArray(frames) || frames.length !== Math.ceil(bytes * 15 / (2 * rate)) ||
          !frames.every(f => typeof f === "string" && f.startsWith("/9j/") && f.length < 500000)) {
        throw Error("Colab 프레임 응답 오류");
      }
      return frames;
    },
  };
}
