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
  const requests = [];
  const connect = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://api.openai.com/v1/responses") {
      requests.push(JSON.parse(init.body));
      return Response.json({ status: "completed", output: [{
        type: "function_call", name: "teach", call_id: "turn",
        arguments: JSON.stringify({ mode: "calm", transcript: "Merci", speech: "Très bien !", expression: "neutral", gesture: "none" }),
      }] });
    }
    return { status: 101, webSocket: (first.socket.readyState === 1 ? first : next).socket };
  });
  return { ...first, next, connect, events, requests, emit: e => events.push(e) };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test("GPT-Live receives only paced silence and Astra's readout, even when the microphone is open", async t => {
  const { connect, sent, events, incoming, socket, requests, emit } = service(t);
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
  const pcm = new Uint8Array(6400).fill(123);
  voice.audio(pcm.buffer);
  t.mock.timers.tick(80);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { type: "session.input_audio.append", audio: quiet });
  voice.end();
  await tick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].input.at(-1).content.find(c => c.type === "input_audio").audio_url,
    "data:audio/pcm;base64," + btoa("{".repeat(pcm.length)));
  assert.equal(sent.at(-1).type, "session.instructions.append");
  assert.match(sent.at(-1).content, /<say>Très bien !<\/say>/);
  incoming({ type: "session.output_transcript.delta", delta: "Très bien !" });
  delta("AP8=");
  for (let i = 0; i < 18; i++) delta(quiet);
  assert.equal(events.find(e => e.role === "tutor").text, "Très bien !");
  assert.equal(events.filter(e => e.type === "audio").length, 16);
  assert.deepEqual(events.at(-1), { type: "end" });
  voice.close();
  assert.equal(sent.at(-1).type, "session.close");
  incoming({ type: "session.closed" });
  assert.equal(socket.readyState, 3);
  assert.equal(events.filter(e => e.type === "error").length, 0);
});

test("GPT readout stays interruptible through leading silence and measures only the first voiced packet", async t => {
  const log = t.mock.method(console, "log", () => {});
  const { sent, events, emit, incoming } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  const say = async () => {
    voice.speech();
    voice.audio(new ArrayBuffer(1280));
    const turn = voice.pause();
    t.mock.timers.tick(360);
    await turn;
    assert.match(sent.at(-1).content, /slowly.*<say>Très bien !<\/say>/);
  };
  const delta = data => incoming({ type: "session.output_audio.delta", delta: data });
  const thinking = () => events.filter(e => e.type === "thinking").map(e => e.active);
  const logs = () => log.mock.calls.map(c => c.arguments[0]).filter(e => e.event === "gpt.first_audio");
  await say();
  delta("AAA=");
  assert.deepEqual(thinking(), [true]);
  voice.interrupt();
  delta("AP8=");
  assert.deepEqual(thinking(), [true, false]);
  assert.deepEqual(logs(), []);
  assert.ok(!events.some(e => e.type === "audio" || e.type === "cue"));
  await say();
  t.mock.timers.tick(120);
  delta("AAA=");
  t.mock.timers.tick(80);
  delta("AP8=");
  delta("AP8=");
  assert.deepEqual(thinking(), [true, false, true, false]);
  assert.deepEqual(logs(), [{ event: "gpt.first_audio", pauseToAudioMs: 560, readToAudioMs: 200 }]);
  voice.close();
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

test("GPT renews only confirmed expiry without replaying raw microphone data to the speech model", async t => {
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
  t.mock.timers.tick(80);
  assert.equal(atob(next.sent[1].audio), "\0".repeat(2560));
  assert.deepEqual(events.map(e => e.type), ["ready", "status"]);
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

test("Gemini streams only spoken captions and audio around a silent cue", async t => {
  const { events, incoming, emit } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  incoming({ serverContent: { outputTranscription: { text: "Une " },
    modelTurn: { parts: [{ thought: true, text: "private" }, { thought: true, inlineData: {data:"BAA="} }] } } });
  incoming({ toolCall: { functionCalls: [{ id:"a", name:"show_cue", args:{expression:"smile", gesture:"two"} }] } });
  incoming({ serverContent: { inputTranscription: { text:"Quoi ?" }, outputTranscription: {text:"pomme."},
    modelTurn: { parts: [{inlineData:{data:"AgA="}}] }, turnComplete:true } });
  assert.deepEqual(events, [
    { type:"ready", rate:24000 }, { type:"caption", role:"tutor", text:"Une " },
    { type:"cue", expression:"smile", gesture:"two" }, { type:"caption", role:"user", text:"Quoi ?" },
    { type:"caption", role:"tutor", text:"pomme." }, { type:"audio", data:"AgA=" }, { type:"end" },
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
  assert.equal(events.at(-1).type, "audio");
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

test("Astra uses recent camera frames and text history, while muting and camera off respect their own boundaries", async t => {
  const { sent, events, incoming, emit, requests } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  const jpeg = btoa("\xff\xd8\xff\xd9");
  const second = btoa("\xff\xd8\xff\x00\xff\xd9");
  voice.camera(true);
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(1050);
    voice.video(i === 3 ? second : jpeg);
  }
  const say = () => {
    voice.speech();
    voice.audio(new Uint8Array(6400).fill(12).buffer);
    voice.pause();
    return tick();
  };
  await say();
  const images = req => req.input.at(-1).content.filter(c => c.type === "input_image");
  assert.deepEqual(images(requests[0]).map(x => x.image_url.split(",")[1]), [jpeg, second, jpeg]);
  assert.deepEqual(requests[0].input.at(-1).content.slice(2).map(x => x.type),
    ["input_image", "input_text", "input_image", "input_image"]);
  assert.ok(events.some(e => e.type === "mode" && e.mode === "calm"));
  assert.ok(events.some(e => e.role === "user" && e.text === "Merci"));
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  t.mock.timers.tick(2000);
  assert.deepEqual(events.filter(e => ["audio", "end"].includes(e.type)).map(e => e.type), ["audio", "end"]);
  voice.camera(false);
  voice.video(jpeg);
  await say();
  assert.deepEqual(images(requests[1]), []);
  assert.ok(requests[1].input.some(m => m.role === "user" && m.content[0].text === "Merci" &&
    m.content[0].prompt_cache_breakpoint.mode === "explicit"));
  assert.ok(requests[1].input.some(m => m.role === "assistant" && m.content === "Très bien !"));
  voice.end();
  await say();
  assert.equal(requests.length, 2);
  assert.ok(sent.filter(m => m.audio).every(m => atob(m.audio) === "\0".repeat(2560)));
  voice.close();
});

test("an extended utterance retains its ending and unmuting preserves the delayed speech fallback", async t => {
  const { incoming, emit, events, requests } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  voice.speech();
  for (let i = 0; i < 1510; i++) voice.audio(new ArrayBuffer(1280));
  voice.audio(new Uint8Array([35, 0]).buffer);
  await voice.pause();
  assert.equal(requests.length, 1);
  const clip = requests[0].input.at(-1).content.find(c => c.type === "input_audio");
  assert.ok(atob(clip.audio_url.split(",")[1]).endsWith("#\0"));
  voice.end();
  voice.start();
  t.mock.timers.tick(12000);
  assert.ok(events.some(e => e.role === "tutor" && e.text === "Très bien !"));
  assert.ok(events.some(e => e.type === "status" && e.failedTurn === true));
  voice.close();
});

test("Astra failures disable the current readout without closing the live session or retrying", async t => {
  const { connect, sent, events, incoming, emit, socket } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  connect.mock.mockImplementationOnce(async () => Response.json({ error: { message: "private" } }, { status: 400 }));
  const speak = () => {
    voice.speech();
    voice.audio(new ArrayBuffer(6400));
    return voice.pause();
  };
  await speak();
  assert.deepEqual(events.slice(2), [
    { type: "status", failedTurn: true, message: "Astra가 이번 발화를 처리하지 못했어요." },
    { type: "end" }, { type: "thinking", active: false },
  ]);
  assert.equal(connect.mock.callCount(), 2);
  assert.equal(socket.readyState, 1);
  assert.ok(!sent.some(m => m.content?.includes("<say>")));
  await speak();
  assert.match(sent.at(-1).content, /<say>Très bien !<\/say>/);
  voice.close();
});

test("barge-in cancels pending Astra input before a stale readout reaches GPT-Live", async t => {
  const { connect, sent, incoming, events, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  voice.speech();
  voice.audio(new Uint8Array(6400).fill(12).buffer);
  voice.pause();
  const request = connect.mock.calls.at(-1).arguments;
  assert.equal(request[0], "https://api.openai.com/v1/responses");
  voice.interrupt();
  await tick();
  assert.equal(request[1].signal.aborted, true);
  assert.ok(!sent.some(m => m.content?.includes("<say>")));
  assert.ok(!events.some(e => ["audio", "error", "mode", "status"].includes(e.type)));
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
