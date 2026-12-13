import test from "node:test";
import assert from "node:assert/strict";
import { openVoice } from "./voice.js";

function endpoint() {
  const sent = [];
  const socket = Object.assign(new EventTarget(), {
    readyState: 1,
    accept() {},
    send: (data) => sent.push(JSON.parse(data)),
    close() { this.readyState = 3; },
  });
  function incoming(data) {
    socket.dispatchEvent(new MessageEvent("message", { data: new TextEncoder().encode(JSON.stringify(data)).buffer }));
  }
  return { sent, incoming, socket };
}

function service(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const first = endpoint(), next = endpoint(), events = [];
  const connect = t.mock.method(globalThis, "fetch", async () => ({ status: 101, webSocket: first.socket }));
  connect.mock.mockImplementationOnce(async () => ({ status: 101, webSocket: next.socket }), 1);
  return { ...first, next, connect, events, emit: e => events.push(e) };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("GPT-Live sends paced silence only while muted and groups speech by measured silence", async t => {
  const { connect, sent, events, incoming, socket, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example", OPENAI_LIVE_URL: "wss://voice.example/live" }, "openai", emit);
  assert.equal(connect.mock.calls[0].arguments[0], "https://voice.example/live");
  assert.equal(connect.mock.calls[0].arguments[1].redirect, "manual");
  assert.equal(sent[0].session.audio.format.rate, 16000);
  assert.deepEqual(events, []);
  incoming({ type: "session.started", session: { id: "example" } });
  assert.deepEqual(events, [{ type: "ready", rate: 16000 }]);
  t.mock.timers.tick(80);
  const quiet = sent[1].audio;
  assert.equal(atob(quiet), "\0".repeat(2560));
  const delta = data => incoming({ type: "session.output_audio.delta", delta: data });
  delta(quiet);
  voice.start();
  voice.audio(new Uint8Array([0, 255]).buffer);
  t.mock.timers.tick(80);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { type: "session.input_audio.append", audio: "AP8=" });
  voice.end();
  incoming({ type: "session.output_transcript.delta", delta: "Très bien !" });
  delta("AP8=");
  for (let i = 0; i < 14; i++) delta(quiet);
  assert.equal(events[1].text, "Très bien !");
  assert.equal(events.filter(e => e.type === "audio").length, 11);
  assert.deepEqual(events.at(-1), { type: "end" });
  voice.close();
  assert.equal(sent.at(-1).type, "session.close");
  incoming({ type: "session.closed" });
  assert.equal(socket.readyState, 3);
  assert.equal(events.filter(e => e.type === "error").length, 0);
});

test("an established Gemini connection survives handshake and former lesson timers", async t => {
  const { connect, incoming, emit, socket } = service(t);
  t.mock.method(AbortSignal, "timeout", ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit);
  incoming({ setupComplete: {} });
  t.mock.timers.tick(1800000);
  assert.equal(connect.mock.calls[0].arguments[1].signal.aborted, false);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(socket.readyState, 1);
  voice.close();
});

test("Gemini resumes on GoAway using only a currently valid handle and keeps mic events in order", async t => {
  const { socket, sent, incoming, next, events, connect, emit } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  assert.deepEqual(sent[0].setup.sessionResumption, {});
  assert.deepEqual(sent[0].setup.contextWindowCompression, { slidingWindow: {} });
  incoming({ setupComplete: {} });
  voice.start();
  incoming({ sessionResumptionUpdate: { resumable: true, newHandle: "old" } });
  incoming({ sessionResumptionUpdate: { resumable: false } });
  incoming({ goAway: { timeLeft: "45s" } });
  assert.equal(socket.readyState, 1);
  incoming({ sessionResumptionUpdate: { resumable: true, newHandle: "current" } });
  assert.equal(socket.readyState, 3);
  voice.audio(new Uint8Array([1, 0]).buffer);
  socket.dispatchEvent(Object.assign(new Event("close"), { code: 1000 }));
  await tick();
  assert.equal(connect.mock.callCount(), 2);
  assert.deepEqual(next.sent, [{ setup: { ...sent[0].setup, sessionResumption: { handle: "current" } } }]);
  incoming({ error: { message: "old" } });
  voice.end();
  next.incoming({ setupComplete: {} });
  assert.deepEqual(next.sent.slice(1).map(e => e.realtimeInput), [
    { audio: { data: "AQA=", mimeType: "audio/pcm;rate=16000" } }, { audioStreamEnd: true },
  ]);
  next.incoming({ serverContent: { turnComplete: true } });
  t.mock.timers.tick(1000000);
  assert.deepEqual(events.map(e => e.type), ["ready", "end"]);
  voice.close();
});

test("a disconnected client cancels Gemini handoff and never opens another paid session", async t => {
  const { socket, incoming, connect, emit, events } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  incoming({ sessionResumptionUpdate: { resumable: true, newHandle: "current" } });
  incoming({ goAway: { timeLeft: "30s" } });
  voice.close();
  socket.dispatchEvent(Object.assign(new Event("close"), { code: 1000 }));
  t.mock.timers.tick(30000);
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(events.map(e => e.type), ["ready"]);
});

test("Gemini never falls back to a blank conversation without a usable checkpoint", async t => {
  const { socket, incoming, connect, emit, events } = service(t);
  await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  incoming({ sessionResumptionUpdate: { resumable: false, newHandle: "unusable" } });
  incoming({ goAway: { timeLeft: "30s" } });
  socket.dispatchEvent(Object.assign(new Event("close"), { code: 1011 }));
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(events.map(e => e.type), ["ready", "error"]);
});

test("GPT renews only confirmed expiry with unchanged settings and a visible new-context notice", async t => {
  const { sent, incoming, next, events, connect, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  t.mock.timers.tick(1800000);
  assert.deepEqual(events.map(e => e.type), ["ready"]);
  incoming({ type: "session.closed", reason: "expired" });
  voice.audio(new Uint8Array([1, 0]).buffer);
  await tick();
  assert.deepEqual(next.sent, [sent[0]]);
  assert.equal(next.sent[0].session.store, false);
  next.incoming({ type: "session.started" });
  assert.equal(next.sent[1].audio, "AQA=");
  assert.deepEqual(events.map(e => e.type), ["ready", "status"]);
  assert.match(events[1].message, /이전 대화/);
  next.incoming({ type: "session.closed", reason: "connection_lost" });
  await tick();
  assert.equal(connect.mock.callCount(), 2);
  assert.equal(events.at(-1).type, "error");
});

test("GPT expiry during shutdown or with an error cannot restart billing", async t => {
  const { incoming, connect, emit, events } = service(t);
  await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  incoming({ type: "session.closed", reason: "expired", error: { code: "denied" } });
  incoming({ type: "session.closed", reason: "expired" });
  assert.equal(connect.mock.callCount(), 1);
  assert.deepEqual(events.map(e => e.type), ["ready", "error"]);
});

test("Gemini controls activity manually and delivers multi-part replies", async t => {
  const { connect, sent, events, incoming, emit } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit);
  assert.equal(connect.mock.calls[0].arguments[1].headers["x-goog-api-key"], "example");
  assert.equal(sent[0].setup.realtimeInputConfig.automaticActivityDetection.disabled, true);
  incoming({ setupComplete: {} });
  voice.start();
  voice.audio(new Uint8Array([1, 0]).buffer);
  voice.end();
  assert.deepEqual(sent.slice(1).map(e => e.realtimeInput), [
    { activityStart: {} }, { audio: { data: "AQA=", mimeType: "audio/pcm;rate=16000" } }, { activityEnd: {} },
  ]);
  incoming({ serverContent: {
    inputTranscription: { text: "Tu" }, outputTranscription: { text: "Tout" },
    modelTurn: { parts: [{ inlineData: { data: "AgA=" } }, { inlineData: { data: "AwA=" } }] },
    turnComplete: true,
  } });
  assert.deepEqual(events, [
    { type: "ready", rate: 24000 }, { type: "caption", role: "user", text: "Tu" },
    { type: "caption", role: "tutor", text: "Tout" }, { type: "audio", data: "AgA=" },
    { type: "audio", data: "AwA=" }, { type: "end" },
  ]);
  voice.close();
});

test("hands-free Gemini interrupts playback, ignores a canceled tail and keeps listening", async t => {
  const { sent, events, incoming, emit } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  assert.deepEqual(sent[0].setup.realtimeInputConfig, {
    automaticActivityDetection: { disabled: false }, activityHandling: "START_OF_ACTIVITY_INTERRUPTS",
  });
  incoming({ setupComplete: {} });
  const pcm = new Uint8Array([1, 0]).buffer;
  const part = { parts: [{ inlineData: { data: "AgA=" } }] };
  voice.start();
  voice.audio(pcm);
  incoming({ serverContent: { modelTurn: part } });
  incoming({ voiceActivity: { type: "ACTIVITY_START" } });
  incoming({ serverContent: { interrupted: true, inputTranscription: { text: "Bonjour" } } });
  incoming({ serverContent: { modelTurn: part, turnComplete: true } });
  voice.audio(pcm);
  incoming({ serverContent: { modelTurn: part, turnComplete: true } });
  incoming({ serverContent: { interrupted: true, turnComplete: true } });
  voice.end();
  voice.audio(pcm);
  t.mock.timers.tick(30000);
  voice.start();
  voice.audio(pcm);
  const audio = { audio: { data: "AQA=", mimeType: "audio/pcm;rate=16000" } };
  assert.deepEqual(sent.slice(1).map(e => e.realtimeInput), [audio, audio, { audioStreamEnd: true }, audio]);
  assert.deepEqual(events.map(e => e.type), ["ready", "audio", "interrupt", "caption", "audio", "end", "interrupt"]);
  assert.equal(events[3].text, "Bonjour");
  voice.close();
});

test("hands-free GPT-Live stays duplex and ends audible output once even if silence packets stop", async t => {
  const { sent, events, incoming, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  const pcm = new Uint8Array([0, 255]).buffer;
  voice.audio(pcm);
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  voice.audio(pcm);
  incoming({ type: "session.input_transcript.delta", delta: "Merci" });
  t.mock.timers.tick(2000);
  assert.deepEqual(events.map(e => e.type), ["ready", "audio", "caption", "end"]);
  assert.deepEqual(sent.slice(1).map(e => e.type), ["session.input_audio.append", "session.input_audio.append"]);
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  incoming({ type: "session.output_audio.delta", delta: btoa("\0".repeat(25600)) });
  voice.end();
  t.mock.timers.tick(30000);
  assert.deepEqual(events.slice(4).map(e => e.type), ["audio", "audio", "end"]);
  assert.equal(atob(sent.at(-1).audio), "\0".repeat(2560));
  voice.start();
  voice.audio(pcm);
  assert.equal(sent.at(-1).audio, "AP8=");
  voice.close();
});

test("explains exhausted GPT credit without exposing provider details", async t => {
  const { events, incoming, emit } = service(t);
  await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit);
  incoming({ type: "error", error: { code: "credit_balance_exhausted", message: "private" } });
  assert.match(events[0].message, /OpenAI.*잔액/);
  assert.doesNotMatch(events[0].message, /private/);
});

test("rejects insecure endpoints without calling fetch and suppresses upstream error details", async t => {
  const { connect, events, incoming, emit } = service(t);
  const env = { OPENAI_API_KEY: "example" };
  assert.equal(await openVoice({ ...env, OPENAI_LIVE_URL: "ws://voice.example" }, "openai", emit), null);
  assert.equal(connect.mock.callCount(), 0);
  await openVoice(env, "openai", emit);
  incoming({ type: "error", error: { message: "private upstream message" } });
  assert.deepEqual(events.map(e => e.type), ["error", "error"]);
  assert.doesNotMatch(JSON.stringify(events), /private/);
});
