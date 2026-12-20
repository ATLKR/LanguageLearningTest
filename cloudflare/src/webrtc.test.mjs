import test from "node:test";
import assert from "node:assert/strict";
import {
  openaiSessionConfig,
  createWebRTCSession,
  closeWebRTCSession,
  WebRTCError,
} from "./webrtc.js";
import { expressions, gestures } from "./teacher.js";

const OFFER_SDP = "v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n";
const ANSWER_SDP = "v=0\r\no=- 456 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n";

test("openaiSessionConfig configures WebRTC duplex with video-capable instructions and gpt-6-luna delegation", () => {
  const seed = [
    { role: "user", content: "Bonjour Camille" },
    { role: "assistant", content: "Salut !" },
  ];
  const cfg = openaiSessionConfig({ level: "b1", history: seed, webrtc: true });
  assert.equal(cfg.model, "gpt-live-1.2");
  assert.equal(cfg.store, false);
  assert.deepEqual(cfg.audio, { output: { voice: "marin" } });
  assert.match(cfg.instructions, /You are Camille/);
  assert.match(cfg.instructions, /intermediate level \(B1\)/);
  assert.match(cfg.instructions, /Learner: Bonjour Camille/);
  assert.match(cfg.instructions, /optional video \(camera or screen share\)/i);
  assert.doesNotMatch(cfg.instructions, /voice-only with no camera/i);
  assert.equal(cfg.delegation.type, "responses");
  assert.equal(cfg.delegation.responses.model, "gpt-6-luna");
  assert.deepEqual(cfg.delegation.responses.tools.map(t => t.name ?? t.type), ["web_search", "avatar_cue"]);
  const cueTool = cfg.delegation.responses.tools.find(t => t.name === "avatar_cue");
  assert.deepEqual(cueTool.parameters.properties.expression.enum, expressions);
  assert.deepEqual(cueTool.parameters.properties.gesture.enum, gestures);
});

test("createWebRTCSession relays SDP offer with server API key and returns answer + session id", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return Response.json({
      session: { id: "live_abc123" },
      transport: { type: "webrtc", sdp: ANSWER_SDP },
    }, { status: 201 });
  });
  const result = await createWebRTCSession(
    { OPENAI_API_KEY: "sk-secret-key", OPENAI_LIVE_URL: "wss://voice.example/v1/live/sessions" },
    { sdp: OFFER_SDP, level: "b2", history: [{ role: "user", content: "Salut" }] },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://voice.example/v1/live/sessions");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.redirect, "manual");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-secret-key");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.session.model, "gpt-live-1.2");
  assert.equal(sent.session.store, false);
  assert.deepEqual(sent.transport, { type: "webrtc", sdp: OFFER_SDP });
  assert.deepEqual(result, { sdp: ANSWER_SDP, sessionId: "live_abc123" });
  assert.doesNotMatch(JSON.stringify(result), /sk-secret-key/);
});

test("createWebRTCSession rejects bad SDP, insecure endpoints, and suppresses upstream error details", async t => {
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: { code: "credit_balance_exhausted", message: "internal billing detail" } }, { status: 402 }),
  );

  await assert.rejects(
    createWebRTCSession({}, { sdp: OFFER_SDP }),
    err => err instanceof WebRTCError && err.status === 503 && err.code === "provider_unavailable",
  );
  await assert.rejects(
    createWebRTCSession({ OPENAI_API_KEY: "sk-test" }, { sdp: "not-an-sdp" }),
    err => err instanceof WebRTCError && err.status === 400 && err.code === "invalid_sdp",
  );
  await assert.rejects(
    createWebRTCSession({ OPENAI_API_KEY: "sk-test", OPENAI_LIVE_URL: "http://insecure.example/live" }, { sdp: OFFER_SDP }),
    err => err instanceof WebRTCError && err.status === 500 && err.code === "invalid_url",
  );
  assert.equal(fetchMock.mock.callCount(), 0);

  await assert.rejects(
    createWebRTCSession({ OPENAI_API_KEY: "sk-test" }, { sdp: OFFER_SDP }),
    err => err instanceof WebRTCError && err.status === 402 && err.code === "credit_balance_exhausted" &&
      /잔액/.test(err.message) && !/internal billing detail/.test(err.message),
  );

  t.mock.method(globalThis, "fetch", async () => Response.json({ session: { id: "live_1" }, transport: { sdp: "garbage" } }, { status: 201 }));
  await assert.rejects(
    createWebRTCSession({ OPENAI_API_KEY: "sk-test" }, { sdp: OFFER_SDP }),
    err => err instanceof WebRTCError && err.status === 502 && err.code === "invalid_answer",
  );

  // SDP answer without a valid session ID must be rejected so server-side DELETE is always possible.
  for (const badPayload of [
    { transport: { sdp: ANSWER_SDP } },
    { session: { id: "" }, transport: { sdp: ANSWER_SDP } },
    { session: { id: "../evil" }, transport: { sdp: ANSWER_SDP } },
    { id: "has spaces", transport: { sdp: ANSWER_SDP } },
  ]) {
    t.mock.method(globalThis, "fetch", async () => Response.json(badPayload, { status: 201 }));
    await assert.rejects(
      createWebRTCSession({ OPENAI_API_KEY: "sk-test" }, { sdp: OFFER_SDP }),
      err => err instanceof WebRTCError && err.status === 502 && err.code === "invalid_answer",
    );
  }
});

test("closeWebRTCSession sends DELETE with server API key and rejects unsafe session IDs", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, init });
    return new Response(null, { status: 204 });
  });
  assert.equal(await closeWebRTCSession({ OPENAI_API_KEY: "sk-key" }, "../evil"), false);
  assert.equal(await closeWebRTCSession({ OPENAI_API_KEY: "sk-key" }, ""), false);
  assert.equal(calls.length, 0);

  assert.equal(await closeWebRTCSession({ OPENAI_API_KEY: "sk-key" }, "live_abc123"), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.openai.com/v1/live/sessions/live_abc123");
  assert.equal(calls[0].init.method, "DELETE");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-key");
});
