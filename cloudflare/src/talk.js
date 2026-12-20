import { openVoice } from "./voice.js";
import { createWebRTCSession, closeWebRTCSession, WebRTCError } from "./webrtc.js";
import { clearMemory, loadMemory, saveMemory } from "./memory.js";
import { addVoiceSeconds, loadUsage, remainingSeconds } from "./usage.js";

export async function talk(client, env, provider, renderer, finish, continuous = false,
  deliver = event => client.send(JSON.stringify(event)), level = "", learner = "", remember = false) {
  let voice, timeout, budgetTimer, startedAt = 0, recorded = false;
  let rate, lastInput = 0, lastMessage = Date.now();
  let phase = "connecting", input = 0, output = 0, messages = 0;
  let packet = 0, first = 0, generation = 0, pcm = "", rendering = false;
  let playUntil = 0, lastRendered = 0, reset = true;
  const pending = [];

  function discardFrames() {
    generation++;
    pcm = "";
    pending.length = 0;
    playUntil = 0;
    reset = true;
  }

  function cleanup() {
    if (phase === "closed") return;
    phase = "closed";
    discardFrames();
    clearTimeout(timeout);
    clearTimeout(budgetTimer);
    // Count the paid session against today's cap exactly once, however it
    // ended. The counter holds seconds only, never content.
    if (startedAt && !recorded) {
      recorded = true;
      void addVoiceSeconds(env, (Date.now() - startedAt) / 1000);
    }
    client.removeEventListener("message", receive);
    client.removeEventListener("detach", suspend);
    try { voice?.close(); } catch { /* A concurrent upstream disconnect already closed the socket. */ }
  }

  function suspend() {
    discardFrames();
    input = output = 0;
    voice.camera(false);
    if (phase === "listening") {
      phase = "idle";
      voice.end(true);
    }
    voice.interrupt();
  }

  function stop(message) {
    if (phase === "closed") return;
    try {
      if (message && client.readyState === 1) deliver({ type: "error", message });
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
    try { deliver(event); }
    catch { stop(); }
  }

  function watch(ms, message) {
    clearTimeout(timeout);
    timeout = setTimeout(() => stop(message), ms);
  }

  function interrupt(ack) {
    discardFrames();
    send({ type: "interrupt", ack });
  }

  function skipVideo(batch) {
    return generation !== batch.generation || Date.now() > batch.expires || client.bufferedAmount > 512 * 1024;
  }

  // One kernel request at a time. Preserve imminent playback during bursts, never delay audio.
  async function flush() {
    if (!pcm) return;
    while (pending.length && skipVideo(pending[0])) pending.shift();
    if (pending.length === 12) pending.pop();
    // Match the phone's 220 ms GPU playback lead and 120 ms late-frame allowance.
    pending.push({ id: first, last: packet, generation, pcm, reset, expires: playUntil + 340 });
    reset = false;
    pcm = "";
    if (rendering) return;
    rendering = true;
    while (pending.length) {
      const batch = pending.shift();
      if (skipVideo(batch)) continue;
      try {
        const frames = await renderer.render(btoa(batch.pcm), rate, batch.reset || batch.id !== lastRendered + 1);
        if (skipVideo(batch)) continue;
        lastRendered = batch.last;
        send({ type: "frames", id: batch.id, frames, fps: 25 });
      } catch {
        discardFrames();
        renderer = null;
        send({ type: "status", gpu:false, message: "GPU 연결이 끊겨 기본 립싱크와 음성으로 계속합니다." });
      }
    }
    rendering = false;
  }

  function audio(data) {
    const bytes = atob(data);
    output += bytes.length;
    // A long story is a legitimate request, so a connected phone gets the reply cut.
    // A phone that cannot receive it has nothing to cut.
    if (output > 30 * rate * 2) {
      if (client.detached) return stop("한 번의 응답이 30초를 넘었어요.");
      voice.interrupt(true);
      output = 0;
      send({ type: "status", message: "답변이 30초를 넘어 여기서 끊었어요. 이어서 물어봐 주세요." });
      return interrupt(true);
    }
    if (typeof renderer?.render !== "function") return send({ type: "audio", data, id: ++packet });
    const size = rate * 2 * 0.16; // 160 ms = four frames at 25 fps.
    for (let offset = 0; offset < bytes.length;) {
      const part = bytes.slice(offset, offset + size - pcm.length);
      offset += part.length;
      const id = ++packet;
      send({ type: "audio", data: part === bytes ? data : btoa(part), id });
      if (phase === "closed") return;
      playUntil = Math.max(playUntil, Date.now()) + part.length * 500 / rate;
      if (!pcm) first = id;
      pcm += part;
      if (pcm.length === size) flush();
    }
  }

  function emit(event) {
    if (phase === "closed") return;
    if (event.type === "error") return stop(event.message);
    if (event.type === "ready") {
      rate = event.rate;
      phase = "idle";
      return send(renderer ? { ...event, gpu: !!renderer.render } : event);
    }
    if (client.detached && event.type !== "mode") return;
    if (["caption", "status", "mode", "sources", "thinking", "cue"].includes(event.type)) return send(event);
    if (event.type === "interrupt") {
      output = 0;
      if (phase === "waiting") {
        clearTimeout(timeout);
        phase = "idle";
      }
      return interrupt();
    }
    if (!continuous && phase === "listening") {
      phase = "waiting";
      voice.end();
      send({ type: "reply" });
      if (phase === "closed") return;
    }
    if (event.type === "audio") {
      if (!continuous) {
        phase = "waiting";
        watch(40000, "음성 응답이 지연돼 연습을 종료했어요.");
      }
      audio(event.data);
    } else if (event.type === "end") {
      output = 0;
      // Remember the finished exchange so the next call can continue the thread.
      if (remember && typeof voice?.history === "function") void saveMemory(env, learner, voice.history());
      clearTimeout(timeout);
      if (!continuous) phase = "idle";
      send(event);
      flush();
      reset = true;
    }
  }

  function receive({ data }) {
    if (phase === "closed") return;
    const received = Date.now();
    messages = Math.max(0, messages - (received-lastMessage)*.04) + 1;
    lastMessage = received;
    if (messages > 100) return stop("음성 전송 속도 제한을 넘었어요.");
    if (data instanceof ArrayBuffer) {
      if (phase !== "listening") return;
      // One second of burst tolerance. Long silences and mute toggles cannot bank extra credit.
      const now = Date.now();
      input = Math.max(0, input - (now - lastInput) * 32) + data.byteLength;
      lastInput = now;
      if (input > 32000) {
        return stop("마이크 전송 속도가 너무 빨라요.");
      }
      return voice.audio(data);
    }
    let message;
    if (typeof data === "string" && data.length <= 65600) {
      try { message = JSON.parse(data); }
      catch { return stop("대화 요청을 읽을 수 없어요."); }
    }
    const type = message?.type;
    if (type === "stop") return stop();
    // An invitation is optional by nature: never end a lesson over one.
    // A learner who starts with the microphone off still hears the greeting,
    // so an invitation is allowed before the first start opens listening.
    if (type === "nudge" && !(continuous && (phase === "listening" || phase === "idle"))) return;
    if (continuous && phase !== "connecting") {
      if (type === "interrupt") {
        // A cut arriving after the turn ended must leave the next caption prefix intact.
        if (provider !== "gemini" || output) voice.interrupt(true);
        output = 0;
        return interrupt(true);
      }
      if (type === "camera" && typeof message.enabled === "boolean") return voice.camera(message.enabled);
      if (type === "video") {
        const frame = message.data;
        if (typeof frame !== "string" || frame.length > 65536 || !frame.startsWith("/9j/")) return;
        try { if (!atob(frame).endsWith("\xff\xd9")) return; } catch { return; }
        return voice.video(frame);
      }
      if (provider === "openai" && phase === "listening") {
        if (type === "speech") return voice.speech();
        if (type === "pause") return voice.pause(message.silence);
      }
      if (type === "nudge") return voice.nudge(message.greeting === true);
    }
    if (type === "start" && phase === "idle") {
      phase = "listening";
      if (!continuous) {
        discardFrames();
        watch(60000, "한 번에 1분까지 말할 수 있어요.");
      }
      voice.start();
    } else if (type === "end") {
      if (phase !== "listening") return;
      phase = continuous ? "idle" : "waiting";
      if (!continuous) watch(40000, "음성 모델의 응답이 지연되고 있어요.");
      voice.end();
    } else stop("지원하지 않는 대화 요청이에요.");
  }

  try {
    // The daily cap is checked before the paid connection opens, and a timer
    // ends the session when the remaining budget runs out mid-lesson. The
    // rest of the day's study belongs to subscription voice and lectures.
    const usage = await loadUsage(env);
    const remaining = remainingSeconds(usage);
    if (remaining <= 0) {
      return stop("오늘 API 수업 상한 " + Math.round(usage.capSeconds / 60) +
        "분을 다 썼어요. 나머지는 구독 음성으로 이어가세요."), cleanup;
    }
    startedAt = Date.now();
    budgetTimer = setTimeout(() => stop("오늘 API 수업 상한 " +
      Math.round(usage.capSeconds / 60) + "분에 닿아 수업을 마쳤어요. 나머지는 구독 음성으로 이어가세요."),
      remaining * 1000);
    budgetTimer.unref?.();
    // The learner's record switch decides whether the previous exchange is read
    // back and kept; turning it off clears whatever an earlier call left.
    if (!remember) await clearMemory(env, learner);
    const seed = remember ? await loadMemory(env, learner) : [];
    voice = await openVoice(env, provider, emit, continuous, () => !client.detached, seed, level);
    if (phase === "closed") voice?.close();
    else if (client.readyState !== 1) cleanup();
    else {
      client.addEventListener("message", receive);
      client.addEventListener("detach", suspend);
    }
  } catch {
    stop("음성 서비스를 시작하지 못했어요.");
  }
  return cleanup;
}

// Control plane for browser-direct OpenAI GPT-Live-1.2 WebRTC sessions:
// enforces the daily budget cap (pre-check, mid-session cutoff + server-side
// DELETE, and usage accounting), relays SDP offers without exposing the API
// key, persists opt-in memory, and drives Colab GPU lipsync from tapped PCM.
export async function talkWebRTC(client, env, renderer, finish,
  deliver = event => client.send(JSON.stringify(event)), level = "", learner = "", remember = false,
  onFallback = null) {
  let phase = "init", started = false, startedAt = null, recorded = false;
  let sessionId = "", budgetTimer, negotiating = false, attachGen = 0;
  let usageWrite = Promise.resolve();
  let token = crypto.randomUUID();
  let lastMessage = Date.now(), messages = 0;
  let generation = 0, rendering = false, lastRendered = 0;
  const pending = [], history = [];

  function discardFrames() {
    generation++;
    pending.length = 0;
    lastRendered = 0;
  }

  function recordUsage() {
    if (startedAt === null || recorded) return usageWrite;
    recorded = true;
    const elapsed = (Date.now() - startedAt) / 1000;
    startedAt = null;
    usageWrite = usageWrite.then(() => addVoiceSeconds(env, elapsed));
    return usageWrite;
  }

  function closeUpstream() {
    if (!sessionId) return;
    const id = sessionId;
    sessionId = "";
    void closeWebRTCSession(env, id);
  }

  function cleanup() {
    if (phase === "closed") return;
    phase = "closed";
    attachGen++;
    token = "";
    discardFrames();
    clearTimeout(budgetTimer);
    recordUsage();
    closeUpstream();
    client.removeEventListener("message", receive);
    client.removeEventListener("detach", suspend);
  }

  function suspend() {
    attachGen++;
    token = "";
    discardFrames();
    clearTimeout(budgetTimer);
    recordUsage();
    closeUpstream();
    started = false;
  }

  function stop(message, code) {
    if (phase === "closed") return;
    try {
      if (message && client.readyState === 1) {
        deliver(code ? { type: "error", code, message } : { type: "error", message });
      }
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
    try { deliver(event); }
    catch { stop(); }
  }

  function skipVideo(batch) {
    return generation !== batch.generation || Date.now() > batch.expires || client.bufferedAmount > 512 * 1024;
  }

  async function flush() {
    while (pending.length && skipVideo(pending[0])) pending.shift();
    if (rendering || !pending.length) return;
    rendering = true;
    while (pending.length) {
      const batch = pending.shift();
      if (skipVideo(batch)) continue;
      if (typeof renderer?.render !== "function") {
        pending.length = 0;
        break;
      }
      try {
        const frames = await renderer.render(batch.data, 16000, batch.reset || batch.id !== lastRendered + 1);
        if (skipVideo(batch)) continue;
        lastRendered = batch.id;
        send({ type: "frames", id: batch.id, frames, fps: 25 });
      } catch {
        discardFrames();
        renderer = null;
        send({ type: "status", gpu: false, message: "GPU 연결이 끊겨 기본 립싱크와 음성으로 계속합니다." });
      }
    }
    rendering = false;
  }

  async function negotiate(sdp) {
    if (phase === "closed" || client.detached) {
      throw new WebRTCError("진행 중인 수업이 없어요.", 409, "session_closed");
    }
    if (negotiating) throw new WebRTCError("이미 연결을 준비하고 있어요.", 409, "negotiation_in_progress");
    negotiating = true;
    const myGen = attachGen;
    try {
      await usageWrite;
      const usage = await loadUsage(env);
      if (phase === "closed" || client.detached || attachGen !== myGen) {
        throw new WebRTCError("수업이 이미 종료됐어요.", 409, "session_closed");
      }
      const elapsed = startedAt !== null ? Math.ceil((Date.now() - startedAt) / 1000) : 0;
      const remaining = Math.max(0, remainingSeconds(usage) - elapsed);
      if (remaining <= 0) {
        stop("오늘 API 수업 상한 " + Math.round(usage.capSeconds / 60) +
          "분을 다 썼어요. 나머지는 구독 음성으로 이어가세요.", "daily_cap");
        throw new WebRTCError("오늘 API 수업 상한 " + Math.round(usage.capSeconds / 60) +
          "분을 다 썼어요. 나머지는 구독 음성으로 이어가세요.", 429, "daily_cap");
      }
      const created = await createWebRTCSession(env, { sdp, level, history });
      if (phase === "closed" || client.detached || attachGen !== myGen) {
        void closeWebRTCSession(env, created.sessionId);
        throw new WebRTCError("수업이 이미 종료됐어요.", 409, "session_closed");
      }
      if (sessionId && sessionId !== created.sessionId) {
        const prior = sessionId;
        void closeWebRTCSession(env, prior);
      }
      sessionId = created.sessionId;
      if (startedAt === null) {
        startedAt = Date.now();
        recorded = false;
        clearTimeout(budgetTimer);
        budgetTimer = setTimeout(() => {
          stop("오늘 API 수업 상한 " + Math.round(usage.capSeconds / 60) +
            "분에 닿아 수업을 마쳤어요. 나머지는 구독 음성으로 이어가세요.", "daily_cap");
        }, remaining * 1000);
        budgetTimer.unref?.();
      }
      phase = "active";
      return { sdp: created.sdp, sessionId: created.sessionId, remainingSeconds: remaining };
    } finally {
      negotiating = false;
    }
  }

  async function reinit() {
    if (phase === "closed" || client.detached) return;
    await usageWrite;
    if (phase === "closed" || client.detached) return;
    const usage = await loadUsage(env);
    if (phase === "closed" || client.detached) return;
    const remaining = remainingSeconds(usage);
    if (remaining <= 0) {
      return stop("오늘 API 수업 상한 " + Math.round(usage.capSeconds / 60) +
        "분을 다 썼어요. 나머지는 구독 음성으로 이어가세요.", "daily_cap");
    }
    token = crypto.randomUUID();
    started = false;
    send({ type: "webrtc_init", token, gpu: !!renderer?.render, remainingSeconds: remaining });
  }

  function receive({ data }) {
    if (phase === "closed") return;
    const received = Date.now();
    messages = Math.max(0, messages - (received - lastMessage) * .04) + 1;
    lastMessage = received;
    if (messages > 100) return stop("음성 전송 속도 제한을 넘었어요.");
    if (typeof data !== "string" || data.length > 65600) {
      return stop("대화 요청을 읽을 수 없어요.");
    }
    let message;
    try { message = JSON.parse(data); }
    catch { return stop("대화 요청을 읽을 수 없어요."); }
    const type = message?.type;
    if (type === "stop") return stop();
    if (type === "webrtc_started") {
      if (!started) {
        started = true;
        send({ type: "webrtc_ready", gpu: !!renderer?.render });
      }
      return;
    }
    if (type === "webrtc_closed") {
      clearTimeout(budgetTimer);
      recordUsage();
      closeUpstream();
      started = false;
      return;
    }
    if (type === "lipsync_reset") return discardFrames();
    if (type === "lipsync") {
      const { id, data: pcm, reset } = message;
      if (!Number.isSafeInteger(id) || id <= 0 || typeof pcm !== "string" ||
          !pcm.length || pcm.length > 24000 || !/^[A-Za-z0-9+/]+={0,2}$/.test(pcm)) {
        return;
      }
      let bytes;
      try { bytes = atob(pcm).length; } catch { return; }
      if (!bytes || bytes % 2 || bytes > 16000) return;
      if (typeof renderer?.render !== "function") return;
      while (pending.length && skipVideo(pending[0])) pending.shift();
      if (pending.length >= 12) pending.pop();
      pending.push({ id, generation, data: pcm, reset: reset === true, expires: Date.now() + 340 });
      void flush();
      return;
    }
    if (type === "turn") {
      if (!remember) return;
      const clean = text => typeof text === "string" ? text.replace(/\s+/g, " ").trim().slice(0, 400) : "";
      const user = clean(message.user), assistant = clean(message.assistant);
      if (user) history.push({ role: "user", content: user });
      if (assistant) history.push({ role: "assistant", content: assistant });
      if (history.length > 20) history.splice(0, history.length - 20);
      if (user || assistant) void saveMemory(env, learner, history);
      return;
    }
    if (type === "camera" && typeof message.enabled === "boolean") return;
    if (type === "fallback_ws" && !started && typeof onFallback === "function") {
      cleanup();
      onFallback();
      return;
    }
    stop("지원하지 않는 대화 요청이에요.");
  }

  const handle = {
    cleanup,
    negotiate,
    reinit,
    matchesToken: candidate => phase !== "closed" && !client.detached &&
      typeof candidate === "string" && !!token && candidate === token,
  };

  try {
    const usage = await loadUsage(env);
    const remaining = remainingSeconds(usage);
    if (remaining <= 0) {
      stop("오늘 API 수업 상한 " + Math.round(usage.capSeconds / 60) +
        "분을 다 썼어요. 나머지는 구독 음성으로 이어가세요.", "daily_cap");
      return handle;
    }
    if (!remember) await clearMemory(env, learner);
    const seed = remember ? await loadMemory(env, learner) : [];
    history.push(...seed);
    if (phase === "closed" || client.readyState !== 1) {
      cleanup();
      return handle;
    }
    client.addEventListener("message", receive);
    client.addEventListener("detach", suspend);
    send({ type: "webrtc_init", token, gpu: !!renderer?.render, remainingSeconds: remaining });
  } catch {
    stop("음성 서비스를 시작하지 못했어요.");
  }
  return handle;
}
