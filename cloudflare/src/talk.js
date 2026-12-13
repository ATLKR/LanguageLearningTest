import { openVoice } from "./voice.js";

export async function talk(client, env, provider, renderer, finish) {
  let voice, duration, timeout, rate, started;
  let phase = "connecting", input = 0, output = 0, messages = 0;
  let pcm = "", pending = Promise.resolve(), queued = 0;

  function cleanup() {
    if (phase === "closed") return;
    phase = "closed";
    clearTimeout(duration);
    clearTimeout(timeout);
    client.removeEventListener("message", receive);
    try { voice?.close(); } catch { /* A concurrent upstream disconnect already closed the socket. */ }
  }

  function stop(message) {
    if (phase === "closed") return;
    try {
      if (message && client.readyState === 1) client.send(JSON.stringify({ type: "error", message }));
    } catch {
      // The client may have disconnected before receiving the error.
    } finally {
      cleanup();
      finish();
    }
  }

  function send(event) {
    if (phase === "closed") return;
    if (client.readyState !== 1 || client.bufferedAmount > 8 * 1024 * 1024) {
      return stop("휴대폰 연결이 느려 연습을 종료했어요.");
    }
    try { client.send(JSON.stringify(event)); }
    catch { stop(); }
  }

  function watch(ms, message) {
    clearTimeout(timeout);
    timeout = setTimeout(() => stop(message), ms);
  }

  // One Colab kernel accepts one request at a time. Order captions and turn boundaries with the frames.
  function enqueue(action) {
    pending = pending.then(() => {
      if (phase !== "closed") return action();
    }).catch(() => stop("Colab에서 입 모양을 생성하지 못했어요."));
  }

  function render(samples) {
    if (++queued > 30) return stop("Colab 영상 생성이 지연돼 연습을 종료했어요.");
    enqueue(async () => {
      const data = btoa(samples);
      const frames = await renderer.render(data, rate);
      queued--;
      send({ type: "audio", data, frames, fps: 15 });
    });
  }

  function emit(event) {
    if (phase === "closed") return;
    if (event.type === "error") return stop(event.message);
    if (event.type === "ready") {
      rate = event.rate;
      phase = "idle";
      duration = setTimeout(() => stop("오늘의 8분 연습을 마쳤어요."), 480000);
      return send({ ...event, idle: renderer?.idle });
    }
    if (event.type === "caption") {
      if (renderer && event.role === "tutor") return enqueue(() => send(event));
      return send(event);
    }
    if (phase === "listening") {
      phase = "waiting";
      voice.end();
      send({ type: "reply" });
      if (phase === "closed") return;
    }
    if (event.type === "audio") {
      phase = "waiting";
      watch(40000, "음성이나 영상 응답이 지연돼 연습을 종료했어요.");
      const bytes = atob(event.data);
      output += bytes.length;
      if (output > 30 * rate * 2) return stop("한 번의 응답이 30초를 넘었어요.");
      if (!renderer) return send(event);
      pcm += bytes;
      while (pcm.length >= 2 * rate) {
        render(pcm.slice(0, 2 * rate));
        if (phase === "closed") return;
        pcm = pcm.slice(2 * rate);
      }
    } else if (event.type === "end") {
      if (pcm) render(pcm);
      pcm = "";
      output = 0;
      enqueue(() => {
        clearTimeout(timeout);
        phase = "idle";
        send(event);
      });
    }
  }

  function receive({ data }) {
    if (phase === "closed") return;
    if (++messages > 30000) return stop("음성 전송 횟수 제한을 넘었어요.");
    if (data instanceof ArrayBuffer) {
      // Audio already in flight when GPT starts speaking belongs to the closed microphone turn.
      if (phase !== "listening") return;
      input += data.byteLength;
      if (input > 32000 * (1 + (Date.now() - started) / 1000)) {
        return stop("마이크 전송 속도가 너무 빨라요.");
      }
      return voice.audio(data);
    }
    let type;
    if (typeof data === "string" && data.length <= 80) {
      try { type = JSON.parse(data)?.type; }
      catch { return stop("대화 요청을 읽을 수 없어요."); }
    }
    if (type === "stop") return stop();
    if (type === "start" && phase === "idle") {
      phase = "listening";
      started = Date.now();
      input = 0;
      watch(60000, "한 번에 1분까지 말할 수 있어요.");
      voice.start();
    } else if (type === "end") {
      if (phase !== "listening") return;
      phase = "waiting";
      watch(40000, "음성 모델의 응답이 지연되고 있어요.");
      voice.end();
    } else stop("지원하지 않는 대화 요청이에요.");
  }

  try {
    voice = await openVoice(env, provider, emit);
    if (phase === "closed") voice?.close();
    else if (client.readyState !== 1) cleanup();
    else client.addEventListener("message", receive);
  } catch {
    stop("음성 서비스를 시작하지 못했어요.");
  }
  return cleanup;
}
