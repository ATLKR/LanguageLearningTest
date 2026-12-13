const INSTRUCTIONS = "Tu es Camille, partenaire de français niveau A1–A2. Attends que l’élève parle. " +
  "Écoute sans interrompre. Parle lentement en français, en une ou deux phrases simples. " +
  "Pose une seule question. N’utilise aucun outil et ne délègue rien.";
const GEMINI = "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const SILENCE = btoa("\0".repeat(2560)); // 80 ms, mono PCM16 at 16 kHz

// The browser sends paced 16 kHz PCM only while the microphone is open.
export async function openVoice(env, provider, emit) {
  const gpt = provider === "openai";
  const key = gpt ? env.OPENAI_API_KEY : provider === "gemini" && env.GEMINI_API_KEY;
  let socket, deadline, clock, drain, waiting;
  let ready = false, talking = false, closed = false;
  let voiced = false, quietBytes = 0;

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(deadline);
    clearTimeout(waiting);
    clearInterval(clock);
    if (!socket || socket.readyState !== 1) return;
    if (gpt && ready) {
      socket.send(JSON.stringify({ type: "session.close" }));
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
  try {
    const url = new URL(gpt ? env.OPENAI_LIVE_URL || "https://api.openai.com/v1/live/sessions" : GEMINI);
    if (url.protocol === "wss:") url.protocol = "https:";
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
      return fail("Live 주소 설정을 확인하세요.");
    }
    const auth = gpt ? { Authorization: "Bearer " + key } : { "x-goog-api-key": key };
    const res = await fetch(url.href, {
      headers: { Upgrade: "websocket", ...auth }, redirect: "manual", signal: AbortSignal.timeout(12000),
    });
    if (res.status !== 101 || !res.webSocket) return fail(`음성 연결 실패 (HTTP ${res.status})`);
    socket = res.webSocket;
    socket.binaryType = "arraybuffer";
    socket.accept();
  } catch {
    return fail("음성 서비스에 연결할 수 없습니다.");
  }

  function send(event) {
    if (closed) return;
    try { socket.send(JSON.stringify(event)); }
    catch { fail("음성 전송에 실패했습니다."); }
  }

  function caption(role, text) {
    if (typeof text === "string" && text) emit({ type: "caption", role, text });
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
    if (gpt && quietBytes >= 25600) {
      voiced = false;
      emit({ type: "end" });
    }
  }

  function receive(event) {
    if (event.type === "session.closed") {
      clearTimeout(drain);
      socket.close(1000);
      return fail("음성 세션이 종료됐습니다.");
    }
    if (closed) return;
    if (gpt && event.error?.code === "credit_balance_exhausted") {
      return fail("OpenAI API 잔액이 부족해요. Gemini Live를 선택하거나 OpenAI 결제 설정을 확인하세요.");
    }
    if (event.type === "error" || event.error) return fail("음성 모델 요청이 거절됐습니다.");
    if (event.goAway) return fail("음성 세션이 만료됩니다. 다시 연결하세요.");
    if (!ready && (gpt ? event.type === "session.started" : event.setupComplete)) {
      ready = true;
      clearTimeout(deadline);
      deadline = setTimeout(() => fail("10분 연습이 끝났습니다."), 600000);
      if (gpt) clock = setInterval(() => {
        if (!talking) send({ type: "session.input_audio.append", audio: SILENCE });
      }, 80);
      emit({ type: "ready", rate: gpt ? 16000 : 24000 });
    }
    if (!ready) return;
    if (gpt) {
      if (event.type === "session.output_audio.delta") output(event.delta);
      if (event.type === "session.input_transcript.delta") caption("user", event.delta);
      if (event.type === "session.output_transcript.delta") caption("tutor", event.delta);
    } else {
      const content = event.serverContent;
      if (!content) return;
      caption("user", content.inputTranscription?.text);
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

  socket.addEventListener("message", ({ data }) => {
    try { receive(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data))); }
    catch { fail("음성 응답을 읽을 수 없습니다."); }
  });
  socket.addEventListener("error", () => fail("음성 연결에 오류가 발생했습니다."));
  socket.addEventListener("close", () => {
    clearTimeout(drain);
    fail("음성 연결이 끊겼습니다.");
  });
  deadline = setTimeout(() => fail("음성 모델 준비 시간이 초과됐습니다."), 15000);
  send(gpt ? {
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
      realtimeInputConfig: { automaticActivityDetection: { disabled: true }, activityHandling: "NO_INTERRUPTION" },
      inputAudioTranscription: {}, outputAudioTranscription: {},
    },
  });

  return {
    start() {
      if (!ready || closed || talking) return;
      talking = true;
      clearTimeout(waiting);
      if (!gpt) send({ realtimeInput: { activityStart: {} } });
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
      if (!gpt) send({ realtimeInput: { activityEnd: {} } });
      if (!voiced) waiting = setTimeout(() => fail("음성 응답 시간이 초과됐습니다."), 25000);
    },
    close,
  };
}
