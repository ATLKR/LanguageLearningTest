import { upgrade } from "./socket.js";
import { teacher, levelNote, modes, expressions, gestures, avatarCue } from "./teacher.js";
import { tools, handleTools } from "./gemini.js";

const GEMINI = "https://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const SILENCE = btoa("\0".repeat(2560)); // 80 ms, mono PCM16 at 16 kHz
const QUIET_BYTES = 1200 * 32; // 1.2 seconds at 16 kHz PCM16
// A raw HTTP code tells the learner nothing to act on.
export function describeStatus(status) {
  if (status === 401 || status === 403) return "음성 모델 키 권한이 거부됐어요. 소유자에게 키 설정을 확인해 달라고 알려 주세요.";
  if (status === 429) return "음성 모델 사용량 한도에 걸렸어요. 잠시 뒤 다시 시도해 주세요.";
  if (status === 404) return "음성 모델 주소를 찾지 못했어요. 설정의 모델 이름을 확인해 주세요.";
  if (status >= 500) return "음성 모델 서버가 잠시 응답하지 않아요. 잠시 뒤 다시 시도해 주세요.";
  return `음성 연결에 실패했어요 (HTTP ${status}).`;
}

const GREETING = "The lesson just opened. Greet the learner in one short French sentence and invite them to answer.";
const INVITATION = "The learner has been quiet. Invite them to keep going in one short sentence.";

const OPENAI_NOTES = `

This call is voice-only with no camera; if asked what you see, say plainly that you cannot see the camera. Handle everyday conversation directly without delegating. Delegate to the backend only when you need an avatar_cue expression or gesture, a web_search lookup, or a complex correction judgment. Never narrate cues, tools, URLs or delegation.`;

const BACKEND_INSTRUCTIONS = "Handle delegated requests briefly for Camille, a French teacher. Only use avatar_cue when a requested or helpful facial expression or hand gesture is needed, web_search for a requested current public fact, or give a concise correction judgment when needed. Keep search queries non-identifying and replies short.";

const avatarCueTool = {
  type: "function",
  name: "avatar_cue",
  strict: true,
  description: "Show one brief facial expression and hand gesture on the avatar. Use neutral or none for the unused part.",
  parameters: {
    type: "object",
    additionalProperties: false,
    required: ["expression", "gesture"],
    properties: {
      expression: { type: "string", enum: expressions },
      gesture: { type: "string", enum: gestures },
    },
  },
};

function linksFor(items) {
  const citations = items.filter(x => x?.type === "message").flatMap(x => x.content || [])
    .flatMap(part => part?.annotations || []).filter(a => a?.type === "url_citation");
  const sources = items.filter(x => x?.type === "web_search_call").flatMap(x => x.action?.sources || []);
  const links = [];
  for (const source of [...citations, ...sources]) {
    let url;
    try { url = new URL(source.url); } catch { continue; }
    if (url.protocol !== "https:" || url.username || url.password || links.some(x => x.url === url.href)) continue;
    links.push({ title: String(source.title || url.hostname).slice(0, 180), url: url.href });
    if (links.length === 5) break;
  }
  return links;
}

// Both live providers seed memory from a short recap in the system instruction
// and append each completed exchange for the next call.
function recap(seed) {
  const turns = (Array.isArray(seed) ? seed : [])
    .filter(turn => turn && typeof turn.content === "string" && turn.content.trim())
    .slice(-12)
    .map(turn => (turn.role === "user" ? "Learner: " : "Camille: ") + turn.content.replace(/\s+/g, " ").trim());
  return turns.length
    ? `\n\nEarlier calls with this learner, oldest first. Carry on from them and never greet them as new; reuse one expression from them early in the call, and do not claim to remember anything beyond these lines:\n${turns.join("\n")}`
    : "";
}

// The browser sends paced 16 kHz PCM. Both providers converse natively.
export async function openVoice(env, provider, emit, continuous = false, attached = () => true, seed = [], level = "") {
  const gpt = provider === "openai";
  const instructions = teacher + levelNote(level);
  const key = gpt ? env.OPENAI_API_KEY : provider === "gemini" && env.GEMINI_API_KEY;
  let socket, deadline, clock, drain, waiting, quietTimer, suppressTimer;
  let ready = false, talking = false, closed = false;
  let voiced = false, quietBytes = 0, suppressed = false, tutorChars = 0;
  let interrupted;
  let gemini, prefix = "", heard = "", said = "";
  let handle, goAway = false, queued, lastRenewal = -Infinity;
  let camera = false, lastFrame = -Infinity, mode = "conversation";
  const history = [...(Array.isArray(seed) ? seed : [])], seenCalls = new Set();

  function setMode(next) {
    if (!modes.includes(next)) return false;
    if (interrupted) return true;
    if (next !== mode) emit({ type: "mode", mode: next });
    mode = next;
    return true;
  }

  function interrupt(cut = false) {
    if (!gpt) {
      if (cut) {
        interrupted = "phone";
        return finishGemini(true);
      }
      if (gemini) gemini.discardedChars += prefix.length;
      prefix = "";
      return;
    }
    clearTimeout(quietTimer);
    clearTimeout(suppressTimer);
    const active = voiced || !!said;
    voiced = false;
    quietBytes = tutorChars = 0;
    if (active) remember(false);
    if (ready && !closed) {
      send({ type: "session.instructions.append", delegation_id: null, content: "Stop speaking now." });
    }
    if (cut) {
      suppressed = true;
      suppressTimer = setTimeout(() => { suppressed = false; }, 600);
    }
    if (active) emit({ type: "end" });
  }

  // A quiet learner gets an invitation, not dead air. Only a real silence asks.
  async function nudge(greeting = false) {
    if (!gpt) {
      if (!ready || closed || queued || interrupted || gemini) return false;
      send({ clientContent: { turns: [{ role: "user", parts: [{ text: greeting ? GREETING : INVITATION }] }],
        turnComplete: true } });
      return true;
    }
    if (!ready || closed || queued || voiced) return false;
    suppressed = false;
    clearTimeout(suppressTimer);
    send({ type: "session.instructions.append", delegation_id: null, content: greeting ? GREETING : INVITATION });
    return true;
  }

  function close() {
    if (closed) return;
    closed = true;
    prefix = "";
    gemini = undefined;
    seenCalls.clear();
    history.length = 0;
    clearTimeout(deadline);
    clearTimeout(waiting);
    clearTimeout(quietTimer);
    clearTimeout(suppressTimer);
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
    prefix = "";
    gemini = undefined;
    suppressed = false;
    clearInterval(clock);
    clearTimeout(quietTimer);
    clearTimeout(suppressTimer);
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

  // Only locally counted numbers belong here. No provider objects, IDs or text.
  function geminiStats() {
    return gemini ??= {
      started: Date.now(), captionCount: 0, captionChars: 0, afterVoicedCount: 0,
      beforeVoicedChars: 0, discardedChars: 0, thoughtParts: 0, offsetCount: 0,
      nonpositiveEnds: 0, audioChunks: 0, zeroChunks: 0, voicedChunks: 0,
    };
  }

  // Keep the finished exchange, so the next call can continue the thread.
  function remember(withReply = true) {
    const user = heard.replace(/\s+/g, " ").trim(), tutor = said.replace(/\s+/g, " ").trim();
    if (user) history.push({ role: "user", content: user });
    if (tutor && withReply) history.push({ role: "assistant", content: tutor });
    if (history.length > 20) history.splice(0, 4);
    heard = said = "";
  }

  function finishGemini(canceled) {
    if (!gemini) return;
    const { started, generated, ...counts } = gemini;
    // A quiet answer can stay below the voice threshold. Keep it if any sample was nonzero.
    if (!canceled && attached() && counts.audioChunks > counts.zeroChunks) caption("tutor", prefix);
    else counts.discardedChars += prefix.length;
    prefix = "";
    gemini = undefined;
    console.log({ event: "gemini.turn", interrupted: canceled, ...counts });
  }

  function finishSpeech() {
    if (!voiced || closed) return;
    clearTimeout(quietTimer);
    voiced = false;
    quietBytes = tutorChars = 0;
    remember();
    emit({ type: "end" });
  }

  function handleFunctionCall(item) {
    if (item?.type !== "function_call") return;
    const { call_id, name, arguments: raw } = item;
    if (typeof call_id !== "string" || !call_id.trim() || seenCalls.has(call_id)) return;
    if (seenCalls.size >= 128) seenCalls.clear();
    seenCalls.add(call_id);
    let cue;
    if (name === "avatar_cue" && typeof raw === "string") {
      try {
        const args = JSON.parse(raw);
        if (args && typeof args === "object" && !Array.isArray(args) && Object.keys(args).length === 2) {
          cue = avatarCue(args);
        }
      } catch { /* Invalid JSON arguments are rejected below. */ }
    }
    if (cue && !suppressed) emit(cue);
    send({
      type: "response.item.create",
      item: {
        type: "function_call_output",
        call_id,
        output: JSON.stringify(cue ? { result: "ok" } : { error: "Unsupported function or invalid arguments" }),
      },
    });
    send({ type: "response.create" });
  }

  function handleResponseEvent(event) {
    const inner = event.event;
    if (!inner || typeof inner !== "object") return;
    if (inner.type === "response.output_item.done" && inner.item) {
      handleFunctionCall(inner.item);
      const links = linksFor([inner.item]);
      if (links.length && !suppressed) emit({ type: "sources", links });
      return;
    }
    if (inner.type === "response.completed" && Array.isArray(inner.response?.output)) {
      for (const item of inner.response.output) handleFunctionCall(item);
      const links = linksFor(inner.response.output);
      if (links.length && !suppressed) emit({ type: "sources", links });
    }
  }

  function output(data) {
    if (typeof data !== "string") return fail("음성 응답 형식이 잘못됐습니다.");
    const pcm = atob(data);
    if (!pcm.length || pcm.length % 2) return fail("음성 응답 형식이 잘못됐습니다.");
    let i = pcm.length - 2;
    for (; i >= 0; i -= 2) {
      const sample = (pcm.charCodeAt(i) | pcm.charCodeAt(i + 1) << 8) << 16 >> 16;
      if (Math.abs(sample) > 140) break;
    }
    if (gpt) {
      if (suppressed) {
        if (i >= 0) {
          quietBytes = 0;
          clearTimeout(suppressTimer);
          suppressTimer = setTimeout(() => { suppressed = false; }, 600);
        } else {
          quietBytes += pcm.length;
          if (quietBytes >= 16000) {
            suppressed = false;
            quietBytes = 0;
            clearTimeout(suppressTimer);
          }
        }
        return;
      }
      if (i >= 0) {
        voiced = true;
        quietBytes = pcm.length - i - 2;
      } else {
        if (!voiced) return; // Leading digital silence only.
        quietBytes += pcm.length;
      }
      emit({ type: "audio", data });
      if (!closed && voiced && (i >= 0 || quietBytes >= QUIET_BYTES)) {
        clearTimeout(quietTimer);
        if (quietBytes >= QUIET_BYTES) finishSpeech();
        else quietTimer = setTimeout(finishSpeech, 1400);
      }
      return;
    }
    const m = geminiStats();
    m.firstAudioMs ??= Date.now() - m.started;
    m.audioChunks++;
    if (i >= 0) {
      m.voicedChunks++;
      m.firstVoicedMs ??= Date.now() - m.started;
      if (prefix && attached()) caption("tutor", prefix);
      prefix = "";
    } else if (!/[^\0]/.test(pcm)) {
      m.zeroChunks++;
      if (m.zeroChunks === m.audioChunks) return; // Leading digital silence only.
    }
    clearTimeout(waiting);
    emit({ type: "audio", data });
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
      // A phone that never saw a first ready still needs one, even after a failed initial connect.
      const resumed = ready && !!queued;
      ready = true;
      clearTimeout(deadline);
      if (gpt) clock = setInterval(() => {
        if (attached() && !talking) send({ type: "session.input_audio.append", audio: SILENCE });
      }, 80);
      if (queued) {
        const buffered = queued;
        queued = undefined;
        if (gpt && resumed) emit({ type: "status", message: "GPT 음성을 다시 연결했어요. 최근 대화를 이어갈 수 있어요." });
        for (const input of buffered) send(input);
      }
      if (!resumed) emit({ type: "ready", rate: gpt ? 16000 : 24000 });
    }
    if (!ready || queued) return;
    if (gpt) {
      if (event.type === "session.output_audio.delta") return output(event.delta);
      if (event.type === "session.input_transcript.delta") {
        if (typeof event.delta !== "string" || !event.delta) return;
        suppressed = false;
        clearTimeout(suppressTimer);
        if (heard.length < 6000) heard += event.delta;
        return caption("user", event.delta);
      }
      if (event.type === "session.output_transcript.delta") {
        if (suppressed || typeof event.delta !== "string" || !event.delta) return;
        tutorChars += event.delta.length;
        if (tutorChars > 6000) return fail("음성 자막 길이가 한도를 넘었어요.");
        said += event.delta;
        return caption("tutor", event.delta);
      }
      if (event.type === "response.event") return handleResponseEvent(event);
    } else {
      const update = event.sessionResumptionUpdate;
      if (update) handle = update.resumable === true && typeof update.newHandle === "string" && update.newHandle;
      if (event.goAway) goAway = true;
      if (goAway && handle) return renew();
      const content = event.serverContent;
      // Cancellation covers every part of the reply until turnComplete, across phone reconnects.
      if (continuous && content?.interrupted && interrupted !== "provider") {
        interrupted = "provider";
        finishGemini(true);
        emit({ type: "interrupt" });
      }
      if (!interrupted && Array.isArray(event.toolCall?.functionCalls) && event.toolCall.functionCalls.length) {
        if (gemini?.generated) finishGemini(false);
        const m = geminiStats();
        m.firstToolMs ??= Date.now() - m.started;
        m.beforeToolCount ??= m.captionCount;
        m.beforeToolChars ??= m.captionChars;
        m.beforeToolAudio ??= m.audioChunks;
        m.beforeToolZero ??= m.zeroChunks;
        m.beforeToolVoiced ??= m.voicedChunks;
      }
      // Acknowledge blocking calls even when their cues, mode changes and sources are obsolete.
      handleTools(event, send, interrupted ? () => {} : emit, setMode);
      if (!content || closed) return;
      if (typeof content.inputTranscription?.text === "string") heard += content.inputTranscription.text;
      caption("user", content.inputTranscription?.text);
      if (interrupted) {
        if (content.turnComplete) {
          remember(false);
          if (interrupted === "phone") emit({ type: "end" });
          interrupted = undefined;
        }
        return;
      }
      const { text, endOffset } = content.outputTranscription ?? {};
      if (typeof text === "string") said += text;
      if (attached() && typeof text === "string" && text) {
        const m = geminiStats();
        m.firstCaptionMs ??= Date.now() - m.started;
        m.captionCount++;
        m.captionChars += text.length;
        if (typeof endOffset === "string" && /^-?\d{1,12}(?:\.\d{1,9})?s$/.test(endOffset)) {
          m.offsetCount++;
          if (parseFloat(endOffset) <= 0) m.nonpositiveEnds++;
        }
        if (m.voicedChunks) {
          m.afterVoicedCount++;
          caption("tutor", text);
        } else {
          // Gemini can send spoken words before both the PCM and a blocking tool call.
          if (prefix.length + text.length > 6000) return fail("음성 재생 전 자막 길이가 한도를 넘었어요.");
          prefix += text;
          m.beforeVoicedChars += text.length;
        }
      }
      for (const part of content.modelTurn?.parts || []) {
        if (part.thought) geminiStats().thoughtParts++;
        else if (part.inlineData) output(part.inlineData.data);
        if (closed) return;
      }
      // Allow a late caption to finish an audible generation until the next tool or turn end.
      if (content.generationComplete && gemini) {
        if (gemini.audioChunks === gemini.zeroChunks) finishGemini(false);
        else gemini.generated = true;
      }
      if (content.turnComplete) {
        finishGemini(false);
        clearTimeout(waiting);
        remember();
        emit({ type: "end" });
      }
    }
  }

  function startConfig(resume) {
    if (gpt) {
      return {
        type: "session.start",
        session: {
          model: "gpt-live-1.2",
          store: false,
          instructions: instructions + OPENAI_NOTES + recap(history),
          audio: { format: { type: "audio/pcm", rate: 16000 }, output: { voice: "marin" } },
          delegation: {
            type: "responses",
            responses: {
              model: "gpt-6-luna",
              instructions: BACKEND_INSTRUCTIONS,
              tools: [{ type: "web_search" }, avatarCueTool],
            },
          },
        },
      };
    }
    return {
      setup: {
        model: "models/gemini-4-live",
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { languageCode: "fr-FR", voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
        },
        systemInstruction: { parts: [{ text: instructions + `
Before speaking, silently call set_mode if your mode changes. Silently call show_cue once for a requested or useful gesture or expression, otherwise skip it. These actions happen on screen. Never narrate your plans or how you perform these actions.
Speak only your reply to the learner in the language they request. For example, if asked in Korean to wave and say goodbye in French, call show_cue for a wave, then say only “Au revoir !” Camera frames alone never start a conversation.` + recap(seed) }] },
        tools,
        contextWindowCompression: { slidingWindow: {} },
        sessionResumption: resume ? { handle: resume } : {},
        realtimeInputConfig: {
          automaticActivityDetection: { disabled: !continuous },
          activityHandling: continuous ? "START_OF_ACTIVITY_INTERRUPTS" : "NO_INTERRUPTION",
        },
        inputAudioTranscription: {}, outputAudioTranscription: {},
      },
    };
  }

  async function connect(resume) {
    try {
      const res = await upgrade(url.href, auth, 12000);
      if (res.status !== 101 || !res.webSocket) return fail(describeStatus(res.status));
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
        if (ws !== socket) return;
        if (gpt && !closed) return renew();
        fail("음성 연결에 오류가 발생했습니다.");
      });
      ws.addEventListener("close", () => {
        if (ws !== socket) return;
        clearTimeout(drain);
        if (gpt && !closed) return renew();
        fail(goAway ? "Gemini 대화를 이어갈 수 없어요." : "음성 연결이 끊겼습니다.");
      });
      if (!queued) deadline = setTimeout(() => fail("음성 모델 준비 시간이 초과됐습니다."), 15000);
      ws.send(JSON.stringify(startConfig(resume)));
      return true;
    } catch {
      return fail("음성 서비스에 연결할 수 없습니다.");
    }
  }
  if (!await connect()) return null;

  return {
    camera(enabled) {
      if (!gpt) camera = enabled;
    },
    video(data) {
      const at = Date.now();
      if (gpt || !camera || !ready || closed || queued || at - lastFrame < 1000) return;
      lastFrame = at;
      send({ realtimeInput: { video: { mimeType: "image/jpeg", data } } });
    },
    history: () => history,
    speech() {},
    pause() {},
    nudge,
    interrupt,
    start() {
      if (!ready || closed || talking) return;
      talking = true;
      if (!gpt) clearTimeout(waiting);
      if (!gpt && !continuous) send({ realtimeInput: { activityStart: {} } });
    },
    audio(buffer) {
      if (!talking || closed) return;
      if (!(buffer instanceof ArrayBuffer) || !buffer.byteLength || buffer.byteLength > 32000 || buffer.byteLength % 2) {
        return fail("마이크 음성 형식이 잘못됐습니다.");
      }
      const bytes = String.fromCharCode(...new Uint8Array(buffer));
      if (gpt) return send({ type: "session.input_audio.append", audio: btoa(bytes) });
      send({ realtimeInput: { audio: { data: btoa(bytes), mimeType: "audio/pcm;rate=16000" } } });
    },
    end() {
      if (!talking || closed) return;
      talking = false;
      if (gpt) return;
      send({ realtimeInput: continuous ? { audioStreamEnd: true } : { activityEnd: {} } });
      if (!continuous && !voiced) waiting = setTimeout(() => fail("음성 응답 시간이 초과됐습니다."), 25000);
    },
    close,
  };
}
