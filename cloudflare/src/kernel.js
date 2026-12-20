import { upgrade } from "./socket.js";
import portrait from "./camille.json" with { type: "json" };
import { inference } from "./lipsync.js";
import { features } from "./features.js";

// Same fitted lower face as the phone. Only send differences, not full JPEGs.
const lips = [];
const { vertices } = portrait;
for (let i = 0; i < 468 * 7; i += 7) {
  if (vertices[i + 1] >= 700) lips.push(vertices.slice(i, i + 7));
}

const setup = String.raw`
_timing = {}
def _mark(key=None, since=None):
    try:
        import time
        now = time.perf_counter_ns()
        if since is not None:
            _timing[key] = (now - since) // 1_000_000
        return now
    except Exception:
        pass  # Optional diagnostics must never block CUDA startup.

_started = _mark()
import base64, hashlib, io, requests
from concurrent.futures import ThreadPoolExecutor
from IPython.display import display

def phase(name):
    display({"application/json": {"phase": name}}, raw=True)

def fetch_model(grant):
    sent = _mark()
    with requests.get(grant["url"], headers={"Authorization": "Bearer " + grant["token"]},
                      timeout=(6, 25), allow_redirects=False) as response:
        if response.status_code != 200 or hashlib.sha256(response.content).hexdigest() != grant["digest"]:
            raise ValueError("Model verification failed")
        _mark("downloadMs", sent)
        return response.content

meta = get_ipython().kernel.get_parent("shell")["metadata"]
phase("cache")
with ThreadPoolExecutor(max_workers=1) as pool:
    download = pool.submit(fetch_model, meta["cache"])
    import numpy as np, torch
    import torch.nn.functional as F
    _imported = _mark("importsMs", _started)
    if not torch.cuda.is_available():
        raise RuntimeError("No CUDA")
    device = "cuda"
    face = torch.tensor(meta["lips"], device=device, dtype=torch.float32)
    _cuda = _mark("cudaMs", _imported)
    model = download.result()
    _received = _mark("waitMs", _cuda)
    with np.load(io.BytesIO(model), allow_pickle=False) as arrays:
        weights = {k:torch.as_tensor(v, device=device, dtype=torch.float32) for k,v in arrays.items()}
del meta, download, model
_loaded = _mark("weightsMs", _received)
phase("cuda")
${features}
${inference}

x, y = face[:, 0] - 555, face[:, 1] - 779
lip = (1 - (x/141)**2 - (y/69)**2).clamp(min=0)
rounding = torch.stack((-.42*x, .16*y, torch.full_like(x, 22)), 1) * lip[:, None]
opening = face[:, 4:7] * face.new_tensor([1,-1,1])
history = face.new_zeros(0)

@torch.inference_mode()
def render(packet):
    global history
    rate = packet["rate"]
    pcm = np.frombuffer(base64.b64decode(packet["pcm"], validate=True), dtype="<i2").astype(np.float32)
    count = (len(pcm)*25 + rate-1)//rate
    audio = torch.as_tensor(pcm, device=device)/32768
    audio = F.pad(audio, (0,count*(rate//25)-len(audio)))
    if rate != 16000:
        audio = F.interpolate(audio.view(1,1,-1), size=count*640, mode="linear", align_corners=False).flatten()
    # A short causal history avoids resetting the mouth at each packet boundary.
    history = audio if packet["reset"] else torch.cat([history, audio])
    curves = infer(features(F.pad(history, (0,640))))[-count*2-2:-2]
    history = history[-32000:]
    jaw, rounded, closed = curves.reshape(count,2,3).mean(1).unbind(-1)
    level = audio.reshape(count,640).square().mean(1).sqrt()
    gate = ((level-.002)*150).clamp(0,1)
    jaw = ((jaw*1.28+.03)*(1-closed)*gate).clamp(0,1)
    # CUDA vertex stage for the portrait's lips, cheeks and jaw. Half-pixel XYZ deltas.
    delta = jaw[:,None,None]*opening + (gate*rounded*(1-closed))[:,None,None]*rounding
    packed = torch.cat((jaw[:,None]*255, delta.flatten(1)*2+128), dim=1)
    if not packed.is_cuda or not torch.isfinite(packed).all():
        raise ValueError("Invalid GPU output")
    return [base64.b64encode(row.tobytes()).decode("ascii") for row in packed.round().clamp(0,255).byte().cpu().numpy()]

check = render({"rate":24000,"pcm":base64.b64encode(bytes(7680)), "reset":True})
torch.cuda.synchronize()
_mark("warmupMs", _loaded)
_mark("pythonMs", _started)
display({"application/json":{"verified": len(check)==4 and torch.cuda.memory_allocated()>0, "timing": _timing}}, raw=True)
`;

const draw = String.raw`
packet = get_ipython().kernel.get_parent("shell")["metadata"]["avatar"]
display({"application/json":{"frames":render(packet)}}, raw=True)
`;

export async function openRenderer(connectionInfo, status, cache = null, onClose = null) {
  const url = new URL(connectionInfo.url);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
      typeof connectionInfo.token !== "string" || !connectionInfo.token) throw Error("Colab 연결 정보 오류");
  const api = url.href.replace(/\/$/, "") + "/api/kernels";
  const auth = { "X-Colab-Runtime-Proxy-Token": connectionInfo.token };
  status("Colab 커널 시작 중");
  const started = Date.now();
  const created = await fetch(api, {
    method: "POST", redirect: "manual", signal: AbortSignal.timeout(60000),
    headers: { ...auth, "Content-Type": "application/json" }, body: "{}",
  });
  if (created.status !== 201) throw Error("Colab 커널 시작 실패 (" + created.status + ")");
  const { id } = await created.json();
  if (typeof id !== "string" || !/^[\w-]{1,128}$/.test(id)) throw Error("Colab 커널 ID 오류");
  const session = crypto.randomUUID();
  const createdAt = Date.now();
  const upgraded = await upgrade(api + "/" + id + "/channels?session_id=" + session, auth, 30000);
  const ws = upgraded.webSocket;
  if (!ws || upgraded.status !== 101) throw Error("Colab 커널 연결 실패 (" + upgraded.status + ")");
  const connectedAt = Date.now();
  let pending, closed = false;
  const phases = { cache: "R2 입 모양 모델 확인", cuda: "GPU 얼굴 렌더링 검증" };
  function close(reason = "Colab 연결 종료") {
    if (closed) return;
    closed = true;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(Error(reason));
      pending = null;
    }
    if (ws.readyState === 1) ws.close(1000);
    try { onClose?.(reason); } catch { /* A listener failure must not break teardown. */ }
  }
  ws.addEventListener("close", e => close((pending?.label || "Colab") + " 연결 종료 (" + e.code + ")"));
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
  status("Camille 얼굴 준비 중");
  const setupTimeout = 90000;
  const result = await execute(setup, { cache, lips }, "Colab 입 모양 모델 준비", setupTimeout);
  if (result?.verified !== true) {
    close();
    throw Error("Colab GPU 준비 응답 오류");
  }
  try {
    const boot = { event: "kernel.boot", createMs: createdAt - started,
      upgradeMs: connectedAt - createdAt, setupMs: Date.now() - connectedAt };
    // Download overlaps imports and CUDA. Only waitMs adds to the serial path.
    for (const key of ["importsMs", "cudaMs", "waitMs", "weightsMs", "warmupMs", "pythonMs", "downloadMs"]) {
      const ms = result.timing?.[key];
      if (Number.isSafeInteger(ms) && ms >= 0 && ms <= setupTimeout) boot[key] = ms;
    }
    console.log(boot);
  } catch { /* A verified renderer remains usable without telemetry. */ }
  return {
    close,
    alive() {
      return !closed && ws.readyState === 1;
    },
    async ping() {
      if (closed || ws.readyState !== 1) throw Error("Colab 커널 연결 종료");
      await execute("assert callable(render) and torch.cuda.is_available()", {}, "Colab 상태 확인", 4000);
    },
    async render(pcm, rate, reset) {
      if (![16000,24000].includes(rate) || typeof pcm !== "string" || !pcm || pcm.length > 64000 ||
          !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) throw Error("PCM 형식 오류");
      const bytes = atob(pcm).length;
      if (bytes % 2 || bytes > rate * 2) throw Error("PCM 길이 오류");
      const result = await execute(draw, { avatar: { pcm, rate, reset } }, "입 모양 생성", 5000);
      const frames = result?.frames;
      if (!Array.isArray(frames) || frames.length !== Math.ceil(bytes*25/(2*rate)) ||
          !frames.every(frame => typeof frame === "string" && frame.length < 2000 &&
            atob(frame).length === 1 + lips.length*3)) {
        throw Error("Colab 입 모양 응답 오류");
      }
      return frames;
    },
  };
}
