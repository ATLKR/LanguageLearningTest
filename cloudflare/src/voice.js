import { upgrade } from "./socket.js";

const INSTRUCTIONS = "Tu es Camille, partenaire de français niveau A1–A2. Attends que l’élève parle. " +
  "Écoute sans interrompre. Parle lentement en français, en une ou deux phrases simples. " +
  "Pose une seule question. N’utilise aucun outil et ne délègue rien.";
const GEMINI = "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const SILENCE = btoa("\0".repeat(2560)); // 80 ms, mono PCM16 at 16 kHz

// The browser sends paced 16 kHz PCM only while the microphone is open.
export async function openVoice(env, provider, emit, continuous = false) {
  const gpt = provider === "openai";
  const key = gpt ? env.OPENAI_API_KEY : provider === "gemini" && env.GEMINI_API_KEY;
  let socket, deadline, clock, drain, waiting, quietTimer;
  let ready = false, talking = false, closed = false;
  let voiced = false, quietBytes = 0;
  let speechStarted = false, interrupted = false;
  let handle, goAway = false, queued, lastRenewal = -Infinity;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    clearTimeout(waiting);
    clearTimeout(quietTimer);
    clearInterval(clock);
    if (!socket || socket.readyState !== 1) return;
    if (gpt && ready && !queued) {
      try { socket.send(JSON.stringify({ type: "session.close" })); }
      catch { return socket.close(1000); }
      drain = setTimeout(() => socket.close(1000), 5000);
    } else socket.close(1000);
  }

  function fail(message) {
    if (!closed) {
      close();
      emit({ type: "error", message });
    }
    return null;
  }

  if (!key) return fail("음성 모델 또는 API 키 설정을 확인하세요.");
  let url;
  try {
    url = new URL(gpt ? env.OPENAI_LIVE_URL || "https://api.openai.com/v1/live/sessions" : GEMINI);
    if (url.protocol === "wss:") url.protocol = "https:";
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return fail("Live 주소 설정을 확인하세요.");
    }
  } catch {
    return fail("Live 주소 설정을 확인하세요.");
  }
  const auth = gpt ? { Authorization: "Bearer " + key } : { "x-goog-api-key": key };

  function send(event) {
    if (closed) return;
    if (queued) {
      if (queued.length >= 256) return fail("음성 재연결이 지연돼 대화를 종료했어요.");
      queued.push(event);
      return;
    }
    try { socket.send(JSON.stringify(event)); }
    catch { fail("음성 전송에 실패했습니다."); }
  }

  function renew() {
    if (queued || Date.now() - lastRenewal < 30000) return fail("음성 연결을 갱신할 수 없어요.");
    lastRenewal = Date.now();
    queued = [];
    clearInterval(clock);
    clearTimeout(quietTimer);
    finishSpeech();
    if (closed) return;
    const previous = socket, resume = handle;
    socket = handle = undefined;
    goAway = false;
    deadline = setTimeout(() => fail("음성 재연결 시간이 초과됐습니다."), 15000);
    // Gemini rejects a handle still attached to an open socket. GPT already confirmed closure.
    if (!gpt) previous.addEventListener("close", event => {
      if (closed) return;
      if (event.code !== 1000) return fail("Gemini 대화를 이어갈 수 없어요.");
      void connect(resume);
    }, { once: true });
    previous.close(1000);
    if (gpt && !closed) void connect();
  }

  function caption(role, text) {
    if (typeof text === "string" && text) emit({ type: "caption", role, text });
  }

  function finishSpeech() {
    if (!voiced || closed) return;
    voiced = false;
    emit({ type: "end" });
  }

  function output(data) {
    const pcm = atob(data);
    if (!pcm.length || pcm.length % 2) return fail("음성 응답 형식이 잘못됐습니다.");
    if (gpt) {
      // ponytail: GPT-Live has no turn-end event. Quiet speech can split a turn.
      // Use a provider boundary when available, or tune with recorded speech.
      let i = pcm.length - 2;
      for (; i >= 0; i -= 2) {
        const sample = (pcm.charCodeAt(i) | pcm.charCodeAt(i + 1) << 8) << 16 >> 16;
        if (Math.abs(sample) > 140) break;
      }
      if (i >= 0) {
        voiced = true;
        quietBytes = pcm.length - i - 2;
      } else {
        if (!voiced) return;
        quietBytes += pcm.length;
      }
    }
    clearTimeout(waiting);
    emit({ type: "audio", data });
    if (gpt && !closed) {
      clearTimeout(quietTimer);
      if (quietBytes >= 25600) finishSpeech();
      else if (continuous) quietTimer = setTimeout(finishSpeech, 1200);
    }
  }

  function receive(event) {
    if (gpt && event.type === "session.closed") {
      clearTimeout(drain);
      if (!closed && ready && !event.error && event.reason === "expired") return renew();
      socket.close(1000);
      return fail("음성 세션이 종료됐습니다.");
    }
    if (closed) return;
    if (gpt && event.error?.code === "credit_balance_exhausted") {
      return fail("OpenAI API 잔액이 부족해요. Gemini Live를 선택하거나 OpenAI 결제 설정을 확인하세요.");
    }
    if (event.type === "error" || event.error) return fail("음성 모델 요청이 거절됐습니다.");
    if ((!ready || queued) && (gpt ? event.type === "session.started" : event.setupComplete)) {
      ready = true;
      clearTimeout(deadline);
      if (gpt) clock = setInterval(() => {
        if (!talking) send({ type: "session.input_audio.append", audio: SILENCE });
      }, 80);
      if (queued) {
        const buffered = queued;
        queued = undefined;
        if (gpt) emit({ type: "status", message: "GPT 세션이 만료돼 새로 연결했어요. 이전 대화는 이어지지 않아요." });
        for (const input of buffered) send(input);
      } else emit({ type: "ready", rate: gpt ? 16000 : 24000 });
    }
    if (!ready || queued) return;
    if (gpt) {
      if (event.type === "session.output_audio.delta") output(event.delta);
      if (event.type === "session.input_transcript.delta") caption("user", event.delta);
      if (event.type === "session.output_transcript.delta") caption("tutor", event.delta);
    } else {
      const update = event.sessionResumptionUpdate;
      if (update) handle = update.resumable === true && typeof update.newHandle === "string" && update.newHandle;
      if (event.goAway) goAway = true;
      if (goAway && handle) return renew();
      const content = event.serverContent;
      if (continuous && (event.voiceActivity?.type === "ACTIVITY_START" || content?.interrupted)) {
        if (!speechStarted) emit({ type: "interrupt" });
        speechStarted = true;
        if (content?.interrupted) interrupted = true;
      }
      if (!content) return;
      caption("user", content.inputTranscription?.text);
      // Gemini closes an interrupted turn with turnComplete. Discard the canceled tail.
      if (interrupted) {
        if (content.turnComplete) interrupted = speechStarted = false;
        return;
      }
      if (content.modelTurn || content.turnComplete) speechStarted = false;
      caption("tutor", content.outputTranscription?.text);
      for (const part of content.modelTurn?.parts || []) {
        if (part.inlineData) output(part.inlineData.data);
      }
      if (content.turnComplete) {
        clearTimeout(waiting);
        emit({ type: "end" });
      }
    }
  }

  const config = gpt ? {
    type: "session.start",
    session: {
      model: "gpt-live-1.1", instructions: INSTRUCTIONS, store: false, delegation: { type: "client" },
      audio: { format: { type: "audio/pcm", rate: 16000 }, output: { voice: "marin" } },
    },
  } : {
    setup: {
      model: "models/" + (env.GEMINI_LIVE_MODEL || "gemini-4-live"),
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { languageCode: "fr-FR", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
      systemInstruction: { parts: [{ text: INSTRUCTIONS }] },
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: {},
      realtimeInputConfig: {
        automaticActivityDetection: { disabled: !continuous },
        activityHandling: continuous ? "START_OF_ACTIVITY_INTERRUPTS" : "NO_INTERRUPTION",
      },
      inputAudioTranscription: {}, outputAudioTranscription: {},
    },
  };

  async function connect(resume) {
    try {
      const res = await upgrade(url.href, auth, 12000);
      if (res.status !== 101 || !res.webSocket) return fail(`음성 연결 실패 (HTTP ${res.status})`);
      const ws = res.webSocket;
      ws.binaryType = "arraybuffer";
      ws.accept();
      if (closed) return ws.close(1000);
      socket = ws;
      ws.addEventListener("message", ({ data }) => {
        if (ws !== socket) return;
        try { receive(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data))); }
        catch { fail("음성 응답을 읽을 수 없습니다."); }
      });
      ws.addEventListener("error", () => {
        if (ws === socket) fail("음성 연결에 오류가 발생했습니다.");
      });
      ws.addEventListener("close", () => {
        if (ws !== socket) return;
        clearTimeout(drain);
        fail(goAway ? "Gemini 대화를 이어갈 수 없어요." : "음성 연결이 끊겼습니다.");
      });
      if (!queued) deadline = setTimeout(() => fail("음성 모델 준비 시간이 초과됐습니다."), 15000);
      if (resume) config.setup.sessionResumption = { handle: resume };
      ws.send(JSON.stringify(config));
      return true;
    } catch {
      return fail("음성 서비스에 연결할 수 없습니다.");
    }
  }
  if (!await connect()) return null;

  return {
    start() {
      if (!ready || closed || talking) return;
      talking = true;
      clearTimeout(waiting);
      if (!gpt && !continuous) send({ realtimeInput: { activityStart: {} } });
    },
    audio(buffer) {
      if (!talking || closed) return;
      if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength > 32000 || buffer.byteLength % 2) {
        return fail("마이크 음성 형식이 잘못됐습니다.");
      }
      const data = btoa(String.fromCharCode(...new Uint8Array(buffer)));
      send(gpt ? { type: "session.input_audio.append", audio: data }
        : { realtimeInput: { audio: { data, mimeType: "audio/pcm;rate=16000" } } });
    },
    end() {
      if (!talking || closed) return;
      talking = false;
      if (!gpt) send({ realtimeInput: continuous ? { audioStreamEnd: true } : { activityEnd: {} } });
      if (!continuous && !voiced) waiting = setTimeout(() => fail("음성 응답 시간이 초과됐습니다."), 25000);
    },
    close,
  };
}
