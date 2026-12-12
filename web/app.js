/* Camille — French conversation avatar.
 *
 * Playback model: the server pre-renders one frame per 1/fps of audio, so we
 * simply index frames with the audio clock. No timers, no drift, and pause or
 * speed change stay correct for free.
 */

const stateEl = document.getElementById("state");
const timerEl = document.getElementById("timer");
const canvas = document.getElementById("face");
const ctx = canvas.getContext("2d");
const noteEl = document.getElementById("note");
const subFr = document.getElementById("subFr");
const subKo = document.getElementById("subKo");
const subsEl = document.getElementById("subs");
const feedbackEl = document.getElementById("feedback");
const talkBtn = document.getElementById("talk");
const repeatBtn = document.getElementById("repeat");
const nextBtn = document.getElementById("next");
const toggleKo = document.getElementById("toggleKo");
const progressEl = document.getElementById("progress");
const timingsEl = document.getElementById("timings");
const cardsEl = document.getElementById("cards");

const audio = new Audio();
let speed = 1;
let lastTurn = null;
let bitmaps = [];
let rafId = null;
let recording = false;
let mediaRecorder = null;
let chunks = [];
let micStream = null;
let idleBitmap = null;
let sessionRemaining = null;
let timerHandle = null;

function setState(s, label) {
  stateEl.dataset.s = s;
  stateEl.textContent = label;
}

function draw(bm) {
  if (!bm) return;
  if (canvas.width !== bm.width || canvas.height !== bm.height) {
    canvas.width = bm.width;
    canvas.height = bm.height;
  }
  ctx.drawImage(bm, 0, 0);
}

function b64ToBlob(b64, type = "image/jpeg") {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function framesToBitmaps(frames) {
  const out = new Array(frames.length);
  for (let i = 0; i < frames.length; i++) {
    const blob = b64ToBlob(frames[i]);
    out[i] = await createImageBitmap(blob);
  }
  return out;
}

/* ---------------- session clock ---------------- */
function startTimer(sec) {
  sessionRemaining = sec;
  if (timerHandle) clearInterval(timerHandle);
  const tick = () => {
    if (sessionRemaining == null) return;
    const m = Math.floor(sessionRemaining / 60);
    const s = sessionRemaining % 60;
    timerEl.textContent = `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
    if (sessionRemaining <= 0) {
      clearInterval(timerHandle);
      return;
    }
    sessionRemaining -= 1;
  };
  tick();
  timerHandle = setInterval(tick, 1000);
}

/* ---------------- rendering a turn ---------------- */
function renderTimings(t) {
  if (!t) {
    timingsEl.textContent = "";
    return;
  }
  const parts = [];
  if (t.heard) parts.push(`들은 말: ${t.heard}`);
  if (t.timings) {
    parts.push(
      `TTS ${t.timings.tts_ms}ms · params ${t.timings.params_ms}ms · render ${t.timings.render_ms}ms`
    );
  }
  timingsEl.textContent = parts.join("\n");
}

function showFeedback(c) {
  if (!c) {
    feedbackEl.textContent = "";
    return;
  }
  feedbackEl.innerHTML = "";
  const w = document.createElement("span");
  w.className = "wrong";
  w.textContent = c.wrong || "";
  const r = document.createElement("span");
  r.className = "right";
  r.textContent = (c.wrong ? " → " : "") + (c.right || "");
  const why = document.createElement("div");
  why.className = "why";
  why.textContent = c.why_ko || "";
  feedbackEl.append(w, r, why);
}

function showCards(wrap) {
  cardsEl.innerHTML = "";
  if (!wrap) return;
  for (const c of wrap.cards || []) {
    const d = document.createElement("div");
    d.className = "card";
    d.innerHTML = `<div class="fr"></div><div class="ko"></div>`;
    d.querySelector(".fr").textContent = c.fr;
    d.querySelector(".ko").textContent = c.ko;
    cardsEl.appendChild(d);
  }
  if (wrap.turn_count != null) {
    const d = document.createElement("div");
    d.className = "card";
    d.textContent = `${wrap.turn_count}턴 · ${wrap.duration_min}분`;
    cardsEl.appendChild(d);
  }
}

function stopPlayback() {
  audio.pause();
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
}

function playTurn(turn) {
  lastTurn = turn;
  repeatBtn.disabled = false;

  subFr.textContent = turn.reply || "";
  subKo.textContent = turn.reply_ko || "";
  showFeedback(turn.correction);
  renderTimings(turn);

  if (turn.remaining_sec != null) startTimer(turn.remaining_sec);

  stopPlayback();
  audio.src = "data:audio/wav;base64," + turn.audio;
  audio.playbackRate = speed;
  audio.currentTime = 0;

  const fps = turn.fps || 30;
  const n = bitmaps.length;

  setState("speaking", "말하는 중");
  talkBtn.disabled = true;
  progressEl.style.width = "0%";

  const loop = () => {
    const dur = audio.duration || 0;
    const t = audio.currentTime || 0;
    const idx = Math.min(n - 1, Math.max(0, Math.floor(t * fps)));
    draw(bitmaps[idx]);
    if (dur) progressEl.style.width = `${Math.min(100, (t / dur) * 100)}%`;
    rafId = requestAnimationFrame(loop);
  };

  audio.onended = () => {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = null;
    progressEl.style.width = "100%";
    setState("idle", "내 차례");
    talkBtn.disabled = false;
    talkBtn.textContent = "말하기";
    if (turn.session_over && turn.wrap_up) showCards(turn.wrap_up);
  };

  audio.play().then(() => {
    rafId = requestAnimationFrame(loop);
  }).catch((err) => {
    setState("error", "재생 실패 — 클릭 필요");
    talkBtn.disabled = false;
    console.error(err);
  });
}

async function handleResponse(res) {
  if (!res.ok) {
    const text = await res.text();
    setState("error", "오류");
    noteEl.hidden = false;
    noteEl.textContent = `서버 오류 (${res.status})\n${text.slice(0, 300)}`;
    talkBtn.disabled = false;
    return;
  }
  const turn = await res.json();
  if (turn.error) {
    setState("error", "오류");
    noteEl.hidden = false;
    noteEl.textContent = turn.error;
    talkBtn.disabled = false;
    return;
  }
  setState("thinking", "입 모양 만드는 중");
  bitmaps = await framesToBitmaps(turn.frames || []);
  turn.frames = null;
  playTurn(turn);
}

/* ---------------- turns ---------------- */
async function sendGreeting() {
  setState("thinking", "인사 준비 중");
  talkBtn.disabled = true;
  const res = await fetch("/api/greeting", { method: "POST" });
  await handleResponse(res);
}

async function sendAudio(blob) {
  setState("thinking", "듣는 중 → 생각 중");
  const form = new FormData();
  form.append("audio", blob, "speech.webm");
  const res = await fetch("/api/turn", { method: "POST", body: form });
  await handleResponse(res);
}

/* ---------------- recording ---------------- */
async function startRecording() {
  if (!micStream) {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
    });
  }
  chunks = [];
  const mime = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
    ? "audio/webm;codecs=opus"
    : "audio/webm";
  mediaRecorder = new MediaRecorder(micStream, { mimeType: mime });
  mediaRecorder.ondataavailable = (e) => {
    if (e.data.size) chunks.push(e.data);
  };
  mediaRecorder.onstop = async () => {
    const blob = new Blob(chunks, { type: mime });
    if (blob.size < 2000) {
      setState("idle", "내 차례");
      talkBtn.textContent = "말하기";
      return;
    }
    await sendAudio(blob);
  };
  mediaRecorder.start();
  recording = true;
  talkBtn.classList.add("recording");
  talkBtn.textContent = "녹음 중 — 끝나면 누르세요";
  setState("listening", "듣는 중");
}

function stopRecording() {
  recording = false;
  talkBtn.classList.remove("recording");
  if (mediaRecorder && mediaRecorder.state !== "inactive") mediaRecorder.stop();
}

talkBtn.onclick = async () => {
  try {
    if (recording) stopRecording();
    else await startRecording();
  } catch (err) {
    setState("error", "마이크 오류");
    noteEl.hidden = false;
    noteEl.textContent = `마이크를 열 수 없습니다.\n${err.message}`;
  }
};

repeatBtn.onclick = () => {
  if (lastTurn) playTurn(lastTurn);
};

nextBtn.onclick = async () => {
  stopPlayback();
  cardsEl.innerHTML = "";
  feedbackEl.textContent = "";
  subFr.textContent = "";
  subKo.textContent = "";
  await fetch("/api/reset", { method: "POST" });
  await sendGreeting();
};

toggleKo.onclick = () => {
  subsEl.classList.toggle("hide-ko");
  toggleKo.textContent = subsEl.classList.contains("hide-ko")
    ? "한국어 보기"
    : "한국어 숨기기";
};

document.querySelectorAll("#speed button").forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll("#speed button").forEach((x) => x.classList.remove("on"));
    b.classList.add("on");
    speed = parseFloat(b.dataset.v);
    audio.playbackRate = speed;
  };
});

/* ---------------- boot ---------------- */
async function pollStatus() {
  while (true) {
    let s;
    try {
      const res = await fetch("/api/status");
      s = await res.json();
    } catch {
      setState("error", "서버 연결 실패");
      await new Promise((r) => setTimeout(r, 1500));
      continue;
    }
    if (s.engine_error) {
      setState("error", "엔진 오류");
      noteEl.hidden = false;
      noteEl.textContent = s.engine_error;
      return;
    }
    if (s.engine_ready) {
      noteEl.hidden = true;
      talkBtn.disabled = false;
      talkBtn.textContent = "말하기";
      setState("idle", "준비됨");
      return s;
    }
    setState("thinking", `아바타 로딩 ${Math.round(s.init_sec)}s`);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function boot() {
  const idleRes = await fetch("/api/idle").catch(() => null);
  const status = await pollStatus();
  if (status && idleRes && idleRes.ok) {
    idleBitmap = await createImageBitmap(await idleRes.blob());
    draw(idleBitmap);
  }
  if (status) {
    startTimer(status.remaining_sec);
    await sendGreeting();
  }
}

boot();
