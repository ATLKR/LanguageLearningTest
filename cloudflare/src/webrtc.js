import { teacher, levelNote, expressions, gestures } from "./teacher.js";

// A raw HTTP code tells the learner nothing to act on.
export function describeStatus(status) {
  if (status === 401 || status === 403) return "음성 모델 키 권한이 거부됐어요. 소유자에게 키 설정을 확인해 달라고 알려 주세요.";
  if (status === 429) return "음성 모델 사용량 한도에 걸렸어요. 잠시 뒤 다시 시도해 주세요.";
  if (status === 404) return "음성 모델 주소를 찾지 못했어요. 설정의 모델 이름을 확인해 주세요.";
  if (status >= 500) return "음성 모델 서버가 잠시 응답하지 않아요. 잠시 뒤 다시 시도해 주세요.";
  return `음성 연결에 실패했어요 (HTTP ${status}).`;
}

const OPENAI_NOTES = `

This call is voice-only with no camera; if asked what you see, say plainly that you cannot see the camera. Handle everyday conversation directly without delegating. Delegate to the backend only when you need an avatar_cue expression or gesture, a web_search lookup, or a complex correction judgment. Never narrate cues, tools, URLs or delegation.`;

const OPENAI_WEBRTC_NOTES = `

This call uses live audio and optional video (camera or screen share); video is off by default until the learner turns it on. If video is off, blank, or unclear, say plainly that you cannot see it. Handle everyday conversation directly without delegating. Delegate to the backend only when you need an avatar_cue expression or gesture, a web_search lookup, or a complex correction judgment. Never narrate cues, tools, URLs or delegation.`;

const BACKEND_INSTRUCTIONS = "Handle delegated requests briefly for Camille, a French teacher. Only use avatar_cue when a requested or helpful facial expression or hand gesture is needed, web_search for a requested current public fact, or give a concise correction judgment when needed. Keep search queries non-identifying and replies short.";

export const avatarCueTool = {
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

// Both live providers seed memory from a short recap in the system instruction
// and append each completed exchange for the next call.
export function recap(seed) {
  const turns = (Array.isArray(seed) ? seed : [])
    .filter(turn => turn && typeof turn.content === "string" && turn.content.trim())
    .slice(-12)
    .map(turn => (turn.role === "user" ? "Learner: " : "Camille: ") + turn.content.replace(/\s+/g, " ").trim());
  return turns.length
    ? `\n\nEarlier calls with this learner, oldest first. Carry on from them and never greet them as new; reuse one expression from them early in the call, and do not claim to remember anything beyond these lines:\n${turns.join("\n")}`
    : "";
}

export function openaiLiveUrl(env) {
  try {
    const url = new URL(env?.OPENAI_LIVE_URL || "https://api.openai.com/v1/live/sessions");
    if (url.protocol === "wss:") url.protocol = "https:";
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    return url;
  } catch {
    return null;
  }
}

export function openaiSessionConfig({ level = "", history = [], webrtc = false } = {}) {
  const instructions = teacher + levelNote(level) + (webrtc ? OPENAI_WEBRTC_NOTES : OPENAI_NOTES) + recap(history);
  return {
    model: "gpt-live-1.2",
    store: false,
    instructions,
    audio: webrtc
      ? { output: { voice: "marin" } }
      : { format: { type: "audio/pcm", rate: 16000 }, output: { voice: "marin" } },
    delegation: {
      type: "responses",
      responses: {
        model: "gpt-6-luna",
        instructions: BACKEND_INSTRUCTIONS,
        tools: [{ type: "web_search" }, avatarCueTool],
      },
    },
  };
}

export class WebRTCError extends Error {
  constructor(message, status = 502, code = "webrtc_error") {
    super(message);
    this.name = "WebRTCError";
    this.status = status;
    this.code = code;
  }
}

const SESSION_ID = /^[\w.-]{1,128}$/;

// Relay a browser SDP offer to OpenAI /v1/live/sessions with the server's API key.
// Never echo upstream error bodies or credentials back to the client.
export async function createWebRTCSession(env, { sdp, level = "", history = [] } = {}) {
  const key = env?.OPENAI_API_KEY;
  if (!key) throw new WebRTCError("음성 모델 또는 API 키 설정을 확인하세요.", 503, "provider_unavailable");
  if (typeof sdp !== "string" || !sdp.trim() || sdp.length > 65536 || !/^v=0\r?\n/.test(sdp)) {
    throw new WebRTCError("WebRTC 연결 요청 형식이 올바르지 않아요.", 400, "invalid_sdp");
  }
  const url = openaiLiveUrl(env);
  if (!url) throw new WebRTCError("Live 주소 설정을 확인하세요.", 500, "invalid_url");
  let response;
  try {
    response = await fetch(url.href, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        session: openaiSessionConfig({ level, history, webrtc: true }),
        transport: { type: "webrtc", sdp },
      }),
    });
  } catch {
    throw new WebRTCError("음성 서비스에 연결할 수 없어요.", 502, "upstream_unreachable");
  }
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok) {
    if (payload?.error?.code === "credit_balance_exhausted") {
      throw new WebRTCError(
        "OpenAI API 잔액이 부족해요. Gemini Live를 선택하거나 OpenAI 결제 설정을 확인하세요.",
        402, "credit_balance_exhausted",
      );
    }
    const status = response.status >= 400 && response.status < 600 ? response.status : 502;
    throw new WebRTCError(describeStatus(response.status), status, "upstream_" + status);
  }
  const answerSdp = payload?.transport?.sdp;
  const rawId = typeof payload?.session?.id === "string" ? payload.session.id
    : typeof payload?.id === "string" ? payload.id : "";
  const sessionId = SESSION_ID.test(rawId) ? rawId : "";
  if (typeof answerSdp !== "string" || !/^v=0\r?\n/.test(answerSdp) || !sessionId) {
    throw new WebRTCError("WebRTC 응답 형식이 올바르지 않아요.", 502, "invalid_answer");
  }
  return { sdp: answerSdp, sessionId };
}

// Best-effort server-side termination when the daily cap hits or the control
// socket disappears before the browser finishes session.close.
export async function closeWebRTCSession(env, sessionId) {
  const key = env?.OPENAI_API_KEY;
  if (!key || typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) return false;
  const url = openaiLiveUrl(env);
  if (!url) return false;
  try {
    const res = await fetch(url.href.replace(/\/$/, "") + "/" + encodeURIComponent(sessionId), {
      method: "DELETE",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bearer " + key },
    });
    return res.ok || res.status === 404;
  } catch {
    return false;
  }
}
