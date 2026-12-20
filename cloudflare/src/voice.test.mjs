import test from "node:test";
import assert from "node:assert/strict";
import { openVoice, describeStatus } from "./voice.js";
import { levelNote, teacher, expressions, gestures } from "./teacher.js";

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
  const connect = t.mock.method(globalThis, "fetch", async () => {
    return { status: 101, webSocket: (first.socket.readyState === 1 ? first : next).socket };
  });
  return { ...first, next, connect, events, emit: e => events.push(e) };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

// The avatar cannot pucker for /y/, so the tutor has to describe the shape.
test("the prompt names the lip shape it cannot show", () => {
  assert.match(teacher, /tu는 입술을 동그랗게 하고 혀는 앞으로/);
});

test("GPT-Live-1.2 session.start configures native teaching, level, recap and minimal gpt-6-luna delegation", async t => {
  const { connect, sent, events, incoming, emit } = service(t);
  const seed = [
    { role: "user", content: "Je m'appelle Joris" },
    { role: "assistant", content: "Enchanté, Joris !" },
  ];
  const voice = await openVoice(
    { OPENAI_API_KEY: "example", OPENAI_LIVE_URL: "wss://voice.example/live" },
    "openai", emit, true, () => true, seed, "b1",
  );
  assert.equal(connect.mock.calls[0].arguments[0], "https://voice.example/live");
  assert.equal(connect.mock.calls[0].arguments[1].redirect, "manual");
  assert.equal(connect.mock.calls[0].arguments[1].headers.Authorization, "Bearer example");
  const start = sent[0];
  assert.equal(start.type, "session.start");
  assert.equal(start.session.model, "gpt-live-1.2");
  assert.equal(start.session.store, false);
  assert.deepEqual(start.session.audio, { format: { type: "audio/pcm", rate: 16000 }, output: { voice: "marin" } });
  assert.match(start.session.instructions, /You are Camille/);
  assert.match(start.session.instructions, /intermediate level \(B1\)/);
  assert.match(start.session.instructions, /Learner: Je m'appelle Joris/);
  assert.match(start.session.instructions, /Camille: Enchanté, Joris !/);
  assert.match(start.session.instructions, /no camera/i);
  assert.match(start.session.instructions, /Delegate to the backend only when/i);
  const delegation = start.session.delegation;
  assert.equal(delegation.type, "responses");
  assert.equal(delegation.responses.model, "gpt-6-luna");
  assert.ok(delegation.responses.instructions.length < 400);
  assert.deepEqual(delegation.responses.tools.map(tool => tool.name ?? tool.type), ["web_search", "avatar_cue"]);
  const cueTool = delegation.responses.tools.find(tool => tool.name === "avatar_cue");
  assert.deepEqual(cueTool.parameters.properties.expression.enum, expressions);
  assert.deepEqual(cueTool.parameters.properties.gesture.enum, gestures);
  assert.deepEqual(cueTool.parameters.required, ["expression", "gesture"]);
  assert.equal(cueTool.parameters.additionalProperties, false);
  assert.deepEqual(events, []);
  incoming({ type: "session.started", session: { id: "example" } });
  assert.deepEqual(events, [{ type: "ready", rate: 16000 }]);
  voice.close();
});

test("GPT-Live-1.2 streams microphone PCM directly, sends silence only while muted, and ignores camera frames", async t => {
  let attached = true;
  const { sent, events, incoming, socket, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true, () => attached);
  incoming({ type: "session.started" });
  const quiet = btoa("\0".repeat(2560));
  // Muted and attached: keepalive silence advances the full-duplex input stream.
  t.mock.timers.tick(80);
  assert.deepEqual(sent.at(-1), { type: "session.input_audio.append", audio: quiet });
  // Camera frames are ignored on the OpenAI voice-only path.
  voice.camera(true);
  voice.video(btoa("\xff\xd8\xff\xd9"));
  assert.equal(sent.length, 2);
  // While talking: raw 16 kHz PCM streams directly with no interleaved silence.
  voice.start();
  const pcm = new Uint8Array(1280).fill(123);
  voice.audio(pcm.buffer);
  t.mock.timers.tick(160);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[2], { type: "session.input_audio.append", audio: btoa("{".repeat(pcm.length)) });
  // Muting stops mic forwarding and resumes keepalive silence while attached.
  voice.end();
  voice.audio(pcm.buffer);
  assert.equal(sent.length, 3);
  t.mock.timers.tick(80);
  assert.deepEqual(sent[3], { type: "session.input_audio.append", audio: quiet });
  // Detached phone sends no silence.
  attached = false;
  t.mock.timers.tick(240);
  assert.equal(sent.length, 4);
  voice.close();
  assert.equal(sent.at(-1).type, "session.close");
  incoming({ type: "session.closed" });
  assert.equal(socket.readyState, 3);
  assert.equal(events.filter(e => e.type === "error").length, 0);
});

test("GPT-Live-1.2 emits both transcripts and voiced audio, finishes on silence or timeout, and records history", async t => {
  const { events, incoming, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  const quiet = btoa("\0".repeat(2560));
  // Leading digital silence is skipped.
  incoming({ type: "session.output_audio.delta", delta: quiet });
  assert.equal(events.length, 1);
  // Learner and tutor transcripts emit captions directly.
  incoming({ type: "session.input_transcript.delta", delta: "Bonjour " });
  incoming({ type: "session.input_transcript.delta", delta: "Camille" });
  incoming({ type: "session.output_transcript.delta", delta: "Salut ! " });
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  incoming({ type: "session.output_transcript.delta", delta: "Ça va ?" });
  // 1.2 seconds of trailing silence finishes the spoken turn.
  for (let i = 0; i < 15; i++) incoming({ type: "session.output_audio.delta", delta: quiet });
  assert.deepEqual(events.filter(e => e.type === "caption"), [
    { type: "caption", role: "user", text: "Bonjour " },
    { type: "caption", role: "user", text: "Camille" },
    { type: "caption", role: "tutor", text: "Salut ! " },
    { type: "caption", role: "tutor", text: "Ça va ?" },
  ]);
  assert.equal(events.filter(e => e.type === "audio").length, 16);
  assert.deepEqual(events.at(-1), { type: "end" });
  assert.deepEqual(voice.history(), [
    { role: "user", content: "Bonjour Camille" },
    { role: "assistant", content: "Salut ! Ça va ?" },
  ]);
  // A second turn without trailing silence packets finishes after the 1.4s watchdog.
  incoming({ type: "session.input_transcript.delta", delta: "Oui, merci." });
  incoming({ type: "session.output_transcript.delta", delta: "Super !" });
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  t.mock.timers.tick(1400);
  assert.deepEqual(events.at(-1), { type: "end" });
  assert.deepEqual(voice.history().slice(-2), [
    { role: "user", content: "Oui, merci." },
    { role: "assistant", content: "Super !" },
  ]);
  voice.close();
});

test("GPT-Live-1.2 bounds tutor captions and closes on overflow", async t => {
  const { sent, events, incoming, emit, socket } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  incoming({ type: "session.output_transcript.delta", delta: "x".repeat(3001) });
  incoming({ type: "session.output_transcript.delta", delta: "x".repeat(3001) });
  assert.equal(events.at(-1).type, "error");
  assert.equal(sent.at(-1).type, "session.close");
  t.mock.timers.tick(5000);
  assert.equal(socket.readyState, 3);
  voice.close();
});

test("GPT-Live-1.2 handles delegated avatar_cue calls, submits function_call_output + response.create, and rejects invalid args", async t => {
  const { sent, events, incoming, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  // Valid avatar_cue emits cue, sends function_call_output and response.create.
  incoming({
    type: "response.event",
    delegation_id: "del_1",
    event: {
      type: "response.output_item.done",
      item: {
        type: "function_call",
        call_id: "call_1",
        name: "avatar_cue",
        arguments: JSON.stringify({ expression: "smile", gesture: "wave" }),
      },
    },
  });
  assert.deepEqual(events.slice(1), [{ type: "cue", expression: "smile", gesture: "wave" }]);
  assert.deepEqual(sent.slice(1), [
    {
      type: "response.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: JSON.stringify({ result: "ok" }) },
    },
    { type: "response.create" },
  ]);
  // Duplicate call_id in response.completed is ignored; safe web_search links are emitted.
  incoming({
    type: "response.event",
    delegation_id: "del_1",
    event: {
      type: "response.completed",
      response: {
        output: [
          {
            type: "function_call",
            call_id: "call_1",
            name: "avatar_cue",
            arguments: JSON.stringify({ expression: "smile", gesture: "wave" }),
          },
          {
            type: "web_search_call",
            status: "completed",
            action: {
              sources: [
                { title: "Unsafe", url: "http://insecure.example/" },
                { title: "Le Monde", url: "https://www.lemonde.fr/article" },
              ],
            },
          },
        ],
      },
    },
  });
  assert.equal(sent.length, 3);
  assert.deepEqual(events.at(-1), {
    type: "sources",
    links: [{ title: "Le Monde", url: "https://www.lemonde.fr/article" }],
  });
  // Invalid gesture, extra key, or unknown function never emits a cue, but still acknowledges the call.
  const badCalls = [
    { type: "function_call", call_id: "bad_1", name: "avatar_cue", arguments: JSON.stringify({ expression: "smile", gesture: "clap" }) },
    { type: "function_call", call_id: "bad_2", name: "avatar_cue", arguments: JSON.stringify({ expression: "smile", gesture: "none", extra: 1 }) },
    { type: "function_call", call_id: "bad_3", name: "other_tool", arguments: "{}" },
  ];
  const beforeCues = events.filter(e => e.type === "cue").length;
  for (const item of badCalls) {
    incoming({ type: "response.event", event: { type: "response.output_item.done", item } });
    assert.equal(sent.at(-2).type, "response.item.create");
    assert.equal(sent.at(-2).item.call_id, item.call_id);
    assert.ok(JSON.parse(sent.at(-2).item.output).error);
    assert.deepEqual(sent.at(-1), { type: "response.create" });
  }
  assert.equal(events.filter(e => e.type === "cue").length, beforeCues);
  voice.close();
});

test("GPT-Live-1.2 interruption stops speech, suppresses stale tail, preserves learner transcript and resumes cleanly", async t => {
  const { sent, events, incoming, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  incoming({ type: "session.input_transcript.delta", delta: "Explique-moi le subjonctif" });
  incoming({ type: "session.output_transcript.delta", delta: "Alors le subjonctif " });
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  voice.interrupt(true);
  assert.deepEqual(sent.at(-1), {
    type: "session.instructions.append", delegation_id: null, content: "Stop speaking now.",
  });
  assert.deepEqual(events.at(-1), { type: "end" });
  assert.deepEqual(voice.history(), [{ role: "user", content: "Explique-moi le subjonctif" }]);
  // Stale audio, transcript and cues arriving right after cut are suppressed (while tool calls are still acknowledged).
  const before = events.length;
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  incoming({ type: "session.output_transcript.delta", delta: "est utilisé..." });
  incoming({
    type: "response.event",
    event: {
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "stale_cue", name: "avatar_cue",
        arguments: JSON.stringify({ expression: "smile", gesture: "wave" }) },
    },
  });
  assert.equal(events.length, before);
  assert.equal(sent.at(-2).item.call_id, "stale_cue");
  assert.deepEqual(sent.at(-1), { type: "response.create" });
  // Learner speaking a new turn lifts suppression immediately.
  incoming({ type: "session.input_transcript.delta", delta: "Plutôt le passé composé." });
  incoming({ type: "session.output_transcript.delta", delta: "D’accord !" });
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.deepEqual(events.slice(before), [
    { type: "caption", role: "user", text: "Plutôt le passé composé." },
    { type: "caption", role: "tutor", text: "D’accord !" },
    { type: "audio", data: "AP8=" },
  ]);
  voice.close();
});

test("GPT-Live-1.2 nudges for opening greeting and quiet learner via session.instructions.append, never while speaking", async t => {
  const { sent, incoming, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  assert.equal(await voice.nudge(true), false);
  incoming({ type: "session.started" });
  assert.equal(await voice.nudge(true), true);
  assert.equal(sent.at(-1).type, "session.instructions.append");
  assert.equal(sent.at(-1).delegation_id, null);
  assert.match(sent.at(-1).content, /^The lesson just opened\./);
  // While Camille is speaking, a nudge is ignored.
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.equal(await voice.nudge(), false);
  t.mock.timers.tick(1400);
  // Once silent, a quiet-learner invitation goes through.
  assert.equal(await voice.nudge(), true);
  assert.match(sent.at(-1).content, /^The learner has been quiet\./);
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

test("GPT renews only confirmed expiry, flushes queued mic audio and carries recent recap", async t => {
  const { incoming, next, events, connect, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  incoming({ type: "session.input_transcript.delta", delta: "Bonjour" });
  incoming({ type: "session.output_transcript.delta", delta: "Salut !" });
  incoming({ type: "session.output_audio.delta", delta: "AP8=" });
  t.mock.timers.tick(1400);
  t.mock.timers.tick(1800000);
  assert.deepEqual(events.map(e => e.type), ["ready", "caption", "caption", "audio", "end"]);
  incoming({ type: "session.closed", reason: "expired" });
  voice.audio(new Uint8Array([1, 0]).buffer);
  await tick();
  assert.equal(next.sent[0].type, "session.start");
  assert.equal(next.sent[0].session.store, false);
  assert.match(next.sent[0].session.instructions, /Learner: Bonjour/);
  assert.match(next.sent[0].session.instructions, /Camille: Salut !/);
  next.incoming({ type: "session.started" });
  assert.deepEqual(next.sent[1], { type: "session.input_audio.append", audio: "AQA=" });
  assert.equal(events.at(-1).type, "status");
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

test("a dropped GPT socket reconnects and keeps streaming audio", async t => {
  const { sent, socket, next, incoming, events, connect, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  socket.readyState = 3;
  socket.dispatchEvent(new Event("close"));
  await tick();
  assert.equal(connect.mock.callCount(), 2);
  assert.deepEqual(next.sent, [sent[0]]);
  assert.equal(events.filter(e => e.type === "error").length, 0);
  next.incoming({ type: "session.started" });
  assert.equal(events.at(-1).type, "status");
  next.incoming({ type: "session.output_audio.delta", delta: btoa("\xff\x7f".repeat(1600)) });
  assert.equal(events.filter(e => e.type === "audio").length, 1);
  voice.close();
});

test("a first GPT connect that drops still delivers one ready before the retry", async t => {
  const { socket, next, events, connect, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit);
  socket.readyState = 3;
  socket.dispatchEvent(new Event("close"));
  await tick();
  assert.equal(connect.mock.callCount(), 2);
  next.incoming({ type: "session.started" });
  assert.deepEqual(events.map(e => e.type), ["ready"]);
  assert.equal(events[0].rate, 16000);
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
    modelTurn: { parts: [{ inlineData: { data: "AgE=" } }, { inlineData: { data: "AwA=" } }] },
    turnComplete: true,
  } });
  assert.deepEqual(events, [
    { type: "ready", rate: 24000 }, { type: "caption", role: "user", text: "Tu" },
    { type: "caption", role: "tutor", text: "Tout" }, { type: "audio", data: "AgE=" },
    { type: "audio", data: "AwA=" }, { type: "end" },
  ]);
  voice.close();
});

test("Gemini supports the same face-only reactions, never extra actions", async t => {
  const { events, incoming, emit, sent } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  const tool = sent[0].setup.tools.flatMap(t => t.functionDeclarations ?? []).find(t => t.name === "show_cue");
  incoming({ setupComplete: {} });
  for (const expression of ["smile", "amused", "sympathetic"]) {
    assert.ok(tool.parameters.properties.expression.enum.includes(expression));
    const args = { expression, gesture: "none" };
    const call = { name: "show_cue", id: expression, args };
    const batch = [{ ...call, id: expression + "x", args: { ...args, withAudio: true } }, call,
      { ...call, id: expression + "y", args: { expression: "surprised", gesture: "wave" } }];
    if (expression === "sympathetic") batch.push({ id: "slow", name: "set_mode", args: { mode: "calm" } });
    incoming({ toolCall: { functionCalls: batch } });
    const replies = sent.at(-1).toolResponse.functionResponses;
    assert.deepEqual(replies.map(r => r.id), batch.map(c => c.id));
    assert.ok(replies[0].response.error && replies[1].response.result && replies[2].response.error);
    assert.deepEqual(events.splice(1), [{ type:"cue", ...args },
      ...(expression === "sympathetic" ? [{ type:"mode", mode:"calm" }] : [])]);
  }
  voice.close();
});

test("Gemini streams only spoken captions and audio around a silent cue", async t => {
  const { events, incoming, emit } = service(t);
  const log = t.mock.method(console, "log", () => {});
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  incoming({ serverContent: { outputTranscription: { text: "Une ", endOffset:"0.000s" },
    modelTurn: { parts: [{ thought: true, text: "private" }, { thought: true, inlineData: {data:"BAA="} }] } } });
  assert.equal(events.length, 1);
  t.mock.timers.tick(15);
  incoming({ toolCall: { functionCalls: [{ id:"a", name:"show_cue", args:{expression:"smile", gesture:"two"} }] } });
  t.mock.timers.tick(5);
  incoming({ serverContent: { inputTranscription: { text:"Quoi ?" }, outputTranscription: {text:"pomme", endOffset:"0.1s"},
    modelTurn: { parts: [{inlineData:{data:"AAA="}}] } } });
  t.mock.timers.tick(30);
  incoming({ serverContent: { modelTurn: { parts: [{inlineData:{data:"AgE="}}] } } });
  incoming({ serverContent: { outputTranscription:{text:".",endOffset:"unknown"}, turnComplete:true } });
  assert.deepEqual(events, [
    { type:"ready", rate:24000 },
    { type:"cue", expression:"smile", gesture:"two" }, { type:"caption", role:"user", text:"Quoi ?" },
    { type:"caption", role:"tutor", text:"Une pomme" }, { type:"audio", data:"AgE=" },
    { type:"caption", role:"tutor", text:"." }, { type:"end" },
  ]);
  assert.deepEqual(log.mock.calls.map(c => c.arguments), [[{
    event:"gemini.turn", interrupted:false, thoughtParts:2, firstCaptionMs:0, firstToolMs:15,
    firstAudioMs:20, firstVoicedMs:50, audioChunks:2, zeroChunks:1, voicedChunks:1,
    captionCount:3, captionChars:10, beforeToolCount:1, beforeToolChars:4,
    beforeToolAudio:0, beforeToolZero:0, beforeToolVoiced:0,
    beforeVoicedChars:9, afterVoicedCount:1, offsetCount:2, nonpositiveEnds:1, discardedChars:0,
  }]]);
  voice.close();
});

test("Gemini keeps speech on both sides of a tool, even with tied timestamps", async t => {
  const { events, incoming, emit } = service(t);
  const log = t.mock.method(console, "log", () => {});
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  const pcm = data => ({inlineData:{data}});
  incoming({serverContent:{modelTurn:{parts:[pcm("AAA="), pcm("AgE=")]}, outputTranscription:{text:"Un, "}}});
  incoming({toolCall:{functionCalls:[{id:"b",name:"show_cue",args:{expression:"smile",gesture:"two"}}]}});
  incoming({serverContent:{modelTurn:{parts:[pcm("AwE=")]}, outputTranscription:{text:"deux !"}, turnComplete:true}});
  assert.deepEqual(events.map(e => e.text ?? e.type), ["ready","Un, ","audio","cue","deux !","audio","end"]);
  const [m] = log.mock.calls[0].arguments;
  assert.deepEqual([m.beforeToolAudio,m.beforeToolZero,m.beforeToolVoiced,m.firstVoicedMs,m.firstToolMs],[2,1,1,0,0]);
  voice.close();
});

test("Gemini retains late spoken fragments until turnComplete and isolates silent tool generations", async t => {
  const { events, incoming, emit } = service(t);
  const log = t.mock.method(console, "log", () => {});
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  const push = serverContent => incoming({serverContent});
  const say = (text, data) => push({outputTranscription:{text}, modelTurn:{parts:[{inlineData:{data}}]}});
  const tool = id => incoming({toolCall:{functionCalls:[{id,name:"show_cue",args:{expression:"nod",gesture:"none"}}]}});
  const heard = () => events.filter(e => e.type === "caption").map(e => e.text).join("");
  say("Bon","AgE=");
  push({generationComplete:true});
  push({outputTranscription:{text:"jour"}});
  push({turnComplete:true});
  assert.equal(heard(),"Bonjour");
  assert.equal(log.mock.callCount(),1);
  assert.equal(log.mock.calls[0].arguments[0].discardedChars,0);
  say("silent","AAA=");
  push({generationComplete:true});
  tool("a");
  say(" !","AgE=");
  push({generationComplete:true});
  tool("b");
  say("unspoken","AAA=");
  push({turnComplete:true});
  assert.equal(heard(),"Bonjour !");
  say("Dou","AgA=");
  push({generationComplete:true});
  push({outputTranscription:{text:"x."}});
  push({turnComplete:true});
  assert.equal(heard(),"Bonjour !Doux.");
  voice.close();
});

test("Gemini keeps quiet speech and pauses but drops silent, canceled and detached prefixes", async t => {
  const { events, incoming, emit } = service(t);
  const log = t.mock.method(console, "log", () => {});
  let attached = true;
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true, () => attached);
  incoming({ setupComplete: {} });
  const push = serverContent => incoming({serverContent});
  const prefix = text => push({outputTranscription:{text}});
  const audio = data => push({modelTurn:{parts:[{inlineData:{data}}]}});
  prefix("private");
  audio("AAA=");
  push({generationComplete:true});
  push({turnComplete:true});
  prefix("canceled");
  push({interrupted:true});
  prefix("stale");
  push({turnComplete:true});
  prefix("discard");
  voice.interrupt();
  attached = false;
  prefix("detached");
  attached = true;
  prefix("천천히");
  audio("AgA=");
  audio("AAA=");
  audio("AgE=");
  audio("AAA=");
  prefix(" please");
  push({turnComplete:true});
  prefix("Tout doux.");
  audio("AwA=");
  push({turnComplete:true});
  assert.deepEqual(events.filter(e => e.type === "caption").map(e => e.text), ["천천히"," please","Tout doux."]);
  assert.deepEqual(events.filter(e => e.type === "audio").map(e => e.data), ["AgA=","AAA=","AgE=","AAA=","AwA="]);
  assert.deepEqual(log.mock.calls.map(c => c.arguments[0].discardedChars), [7,8,7,0]);
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private|stale|detached|please|doux/);
  voice.close();
});

test("Gemini bounds pre-audio text and closes on overflow without exposing it", async t => {
  const { events, incoming, emit, socket } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  for (let i = 0; i < 2; i++) incoming({serverContent:{outputTranscription:{text:"x".repeat(3001)}}});
  assert.deepEqual(events.map(e => e.type), ["ready", "error"]);
  assert.equal(socket.readyState, 3);
  voice.close();
});

test("Gemini acknowledges tools without applying canceled cues, sources or mode changes", async t => {
  const { sent, events, incoming, emit } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  incoming({ setupComplete: {} });
  const mode = { id: "mode", name: "set_mode", args: { mode: "calm" } };
  const cue = { id: "cue", name: "show_cue", args: { expression: "smile", gesture: "wave" } };
  const groundingMetadata = { groundingChunks: [{ web: { uri: "https://example.com/" } }] };
  incoming({
    serverContent: { interrupted: true, groundingMetadata, inputTranscription: { text: "Oui" } },
    toolCall: { functionCalls: [mode, cue, { ...cue, id: "canceled" }] },
    toolCallCancellation: { ids: ["canceled"] },
  });
  assert.deepEqual(sent.at(-1).toolResponse.functionResponses.map(r => [r.id, r.response.result]),
    [["mode", "ok"], ["cue", "ok"]]);
  incoming({ serverContent: { turnComplete: true, groundingMetadata } });
  assert.deepEqual(events.map(e => e.type), ["ready", "interrupt", "caption"]);
  assert.equal(events.at(-1).text, "Oui");
  incoming({ toolCall: { functionCalls: [{ ...mode, id: "next" }, { ...cue, id: "fresh" }] } });
  incoming({ serverContent: { groundingMetadata, turnComplete: true } });
  assert.deepEqual(events.slice(3).map(e => e.type), ["mode", "cue", "sources", "end"]);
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

test("a Gemini invitation is a short text turn, never one on top of a reply", async t => {
  const { incoming, emit, sent } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true);
  assert.equal(await voice.nudge(true), false); // Nothing is sent before setup completes.
  incoming({ setupComplete: {} });
  assert.equal(await voice.nudge(true), true);
  const invite = sent.at(-1).clientContent;
  assert.deepEqual(invite.turns.map(turn => turn.role), ["user"]);
  assert.match(invite.turns[0].parts[0].text, /^The lesson just opened\./);
  assert.equal(invite.turnComplete, true);
  // A quiet learner gets a different line, and no second ask while it is answered.
  incoming({ serverContent: { modelTurn: { parts: [{ inlineData: { data: btoa("abcd") } }] } } });
  assert.equal(await voice.nudge(), false);
  incoming({ serverContent: { turnComplete: true } });
  assert.equal(await voice.nudge(), true);
  assert.match(sent.at(-1).clientContent.turns[0].parts[0].text, /^The learner has been quiet\./);
  voice.close();
});

test("a refused connection explains itself instead of printing a status code", async t => {
  const { connect, events } = service(t);
  connect.mock.mockImplementation(async () => ({ status: 429, webSocket: null }));
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", event => events.push(event), true);
  assert.equal(voice, null);
  assert.match(events.at(-1).message, /사용량 한도/);
  assert.match(describeStatus(403), /키 권한/);
  assert.match(describeStatus(503), /서버가 잠시/);
  assert.match(describeStatus(418), /HTTP 418/);
});

test("a chosen level reaches the instructions, an unknown one changes nothing", async t => {
  const { incoming, emit, sent } = service(t);
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true, () => true, [], "b2");
  assert.match(sent[0].setup.systemInstruction.parts[0].text, /advanced level \(B2–C1\)/);
  assert.match(sent[0].setup.systemInstruction.parts[0].text, /You are Camille/);
  // The recap lifts « … » out of the caption, so the rule has to reach the model.
  assert.match(sent[0].setup.systemInstruction.parts[0].text, /« and »/);
  incoming({ setupComplete: {} });
  voice.close();
  assert.equal(levelNote(""), "");
  assert.equal(levelNote("zz"), "");
  assert.match(levelNote("a1"), /beginner level \(A1–A2\)/);
});

test("a Gemini call opens from the remembered turns and records its own", async t => {
  const { incoming, emit, sent } = service(t);
  const seed = [{ role: "user", content: "Je m'appelle Joris" }, { role: "assistant", content: "Enchanté, Joris !" }];
  const voice = await openVoice({ GEMINI_API_KEY: "example" }, "gemini", emit, true, () => true, seed);
  incoming({ setupComplete: {} });
  const instruction = sent[0].setup.systemInstruction.parts[0].text;
  assert.match(instruction, /Learner: Je m'appelle Joris/);
  assert.match(instruction, /Camille: Enchanté, Joris !/);
  assert.match(instruction, /never greet them as new/);
  // Remembering is only worth it if the expression comes back early, and the
  // tutor must not pretend to remember more than the lines it was given.
  assert.match(instruction, /reuse one expression from them early/);
  assert.match(instruction, /do not claim to remember anything beyond these lines/);
  assert.deepEqual(voice.history(), seed);
  // One finished turn is kept for the next call.
  incoming({ serverContent: { inputTranscription: { text: "Je voudrais un café" } } });
  incoming({ serverContent: { outputTranscription: { text: "Très bien, un café alors." }, turnComplete: true } });
  assert.deepEqual(voice.history().slice(-2), [
    { role: "user", content: "Je voudrais un café" },
    { role: "assistant", content: "Très bien, un café alors." },
  ]);
  // A canceled reply keeps only what the learner actually said.
  incoming({ serverContent: { inputTranscription: { text: "Et un croissant" } } });
  incoming({ serverContent: { interrupted: true } });
  incoming({ serverContent: { turnComplete: true } });
  assert.deepEqual(voice.history().at(-1), { role: "user", content: "Et un croissant" });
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
