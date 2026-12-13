import test from "node:test";
import assert from "node:assert/strict";
import { openVoice } from "./voice.js";

function service(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sent = [], events = [];
  const socket = Object.assign(new EventTarget(), {
    readyState: 1,
    accept() {},
    send: (data) => sent.push(JSON.parse(data)),
    close() { this.readyState = 3; },
  });
  const connect = t.mock.method(globalThis, "fetch", async () => ({ status: 101, webSocket: socket }));
  function incoming(data) {
    socket.dispatchEvent(new MessageEvent("message", { data: new TextEncoder().encode(JSON.stringify(data)).buffer }));
  }
  return { connect, sent, events, incoming, socket, emit: e => events.push(e) };
}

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

test("a successful upgrade stays open after the handshake timeout", async t => {
  const { connect, incoming, emit } = service(t);
  t.mock.method(AbortSignal, "timeout", ms => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit);
  incoming({ setupComplete: {} });
  t.mock.timers.tick(31000);
  assert.equal(connect.mock.calls[0].arguments[1].signal.aborted, false);
  voice.close();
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
