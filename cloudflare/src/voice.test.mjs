import test from "node:test";
import assert from "node:assert/strict";
import { openVoice } from "./voice.js";
import { levelNote, teacher } from "./teacher.js";
import { describeStatus } from "./voice.js";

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

function service(t, speech = "Très bien !", expression = "neutral") {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const first = endpoint(), next = endpoint(), events = [];
  const requests = [];
  const connect = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url === "https://api.openai.com/v1/responses") {
      requests.push(JSON.parse(init.body));
      return Response.json({ status: "completed", output: [{
        type: "function_call", name: "teach", call_id: "turn",
        arguments: JSON.stringify({ mode: "calm", transcript: "Merci", speech, expression, gesture: "none" }),
      }] });
    }
    return { status: 101, webSocket: (first.socket.readyState === 1 ? first : next).socket };
  });
  return { ...first, next, connect, events, requests, emit: e => events.push(e) };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

// The avatar cannot pucker for /y/, so the tutor has to describe the shape.
test("the prompt names the lip shape it cannot show", () => {
  assert.match(teacher, /tu는 입술을 동그랗게 하고 혀는 앞으로/);
});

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

for (const expression of ["smile", "amused", "sympathetic"]) {
  test(`Astra shows one face-only ${expression} reaction before GPT speech`, async t => {
    const { events, emit, requests, sent, incoming } = service(t, "Je vois.", expression);
    const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
    incoming({ type: "session.started" });
    voice.start();
    voice.speech();
    voice.audio(new ArrayBuffer(1280));
    await voice.pause();
    const teach = requests[0].tools.find(tool => tool.name === "teach");
    assert.ok(teach.parameters.properties.expression.enum.includes(expression));
    const cue = { type: "cue", expression, gesture: "none" };
    const cues = () => events.filter(e => e.type === "cue");
    assert.deepEqual(cues(), [cue]);
    assert.match(sent.at(-1).content, /<say>Je vois\.<\/say>$/);
    incoming({ type: "session.output_audio.delta", delta: "AAA=" });
    incoming({ type: "session.output_audio.delta", delta: "AP8=" });
    assert.equal(events.at(-1).type, "audio");
    assert.deepEqual(cues(), [cue]);
    voice.close();
  });
}

async function readout(t, speech) {
  const { events, incoming, emit } = service(t, speech);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  t.after(voice.close);
  incoming({ type: "session.started" });
  voice.start();
  voice.speech();
  voice.audio(new ArrayBuffer(1280));
  await voice.pause();
  const pcm = (n, sample) => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(80);
      incoming({ type: "session.output_audio.delta", delta: btoa(String.fromCharCode(0, sample).repeat(1280)) });
    }
  };
  return {
    voice, events, play: n => pcm(n, 2), quiet: n => pcm(n, 0),
    text: (delta, start_ms, end_ms) => incoming({ type: "session.output_transcript.delta", delta, start_ms, end_ms }),
    captions: () => events.filter(e => e.role === "tutor").map(e => e.text).join(""),
  };
}

test("a second phrase after 1.2 seconds of silence stays in the same GPT readout", async t => {
  const r = await readout(t, "Je vois un rond bleu. Coucou !");
  r.text("Un rond", 8100, 8700);
  assert.equal(r.captions(), "");
  r.play(15);
  r.quiet(9);
  r.text(" bleu.", 8700, 9200); // Late fragment of speech already received.
  r.text(" Coucou !", 10800, 11500); // Future fragment, not evidence of playback.
  assert.equal(r.captions(), "Un rond bleu.");
  r.quiet(10);
  assert.ok(!r.events.some(e => e.type === "end"));
  r.play(8);
  assert.equal(r.captions(), "Un rond bleu. Coucou !");
  r.quiet(15);
  assert.equal(r.events.at(-1).type, "end");
  const count = r.events.length;
  r.play(2);
  r.text("unrelated");
  assert.equal(r.events.length, count);
});

test("a cut during a GPT phrase gap discards pending and late fragments immediately", async t => {
  const r = await readout(t, "Salut ! Ça va ?");
  r.play(12);
  r.text("Salut !"); // Untimed and delayed.
  r.quiet(16);
  r.text(" Ça va ?", 0, 0);
  assert.equal(r.events.filter(e => e.type === "end").length, 0);
  r.voice.interrupt();
  assert.equal(r.events.at(-1).type, "end");
  r.play(10);
  r.quiet(40);
  assert.equal(r.captions(), "Salut !");
  assert.equal(r.events.filter(e => e.type === "end").length, 1);
});

test("a missing second phrase cannot keep a GPT turn alive or publish an unvoiced caption", async t => {
  const r = await readout(t, "Bonjour.");
  r.text("Bonjour.", 4800, 5400);
  r.play(10);
  r.text(" Encore.", 7800, 8200);
  r.quiet(35);
  assert.equal(r.captions(), "Bonjour.");
  assert.equal(r.events.filter(e => e.type === "audio").length, 25);
  assert.equal(r.events.at(-1).type, "end");
});

test("untimed GPT captions can follow a phrase pause without linking a stray next reply", async t => {
  const r = await readout(t, "D’accord. Tu essaies ?");
  r.play(8);
  r.text("D’accord.", 5, 5);
  r.quiet(18);
  r.play(8);
  r.text(" À toi !");
  r.quiet(15);
  assert.equal(r.captions(), "D’accord. À toi !");
  assert.equal(r.events.filter(e => e.type === "end").length, 1);
  assert.equal(r.events.filter(e => e.type === "audio").length, 46);
});

test("an untimed delayed ending can finish the spoken phrase but a silent next phrase cannot", async t => {
  const r = await readout(t, "Un rond bleu. Coucou !");
  r.text("");
  r.quiet(2);
  r.text("Un rond", 0, 0);
  r.quiet(2);
  assert.equal(r.captions(), "");
  r.play(14);
  r.quiet(16);
  r.text(" bleu.");
  r.text(" Coucou !");
  r.quiet(16);
  assert.equal(r.captions(), "Un rond bleu.");
  assert.equal(r.events.at(-1).type, "end");
});

test("a later timestamp cannot anchor a readout that began with untimed text", async t => {
  const r = await readout(t, "Oui. Bien.");
  r.text("Oui.", 0, 0);
  r.play(10);
  r.quiet(10);
  r.text(" Bien.", 2340, 3120);
  r.quiet(30);
  assert.equal(r.captions(), "Oui.");
  assert.equal(r.events.at(-1).type, "end");
});

test("two already spoken phrases do not extend the trailing silence", async t => {
  const r = await readout(t, "Oui. Bien.");
  r.text("Oui.", 100, 900);
  r.play(10);
  r.quiet(4);
  r.text(" Bien.", 1220, 2000);
  r.play(10);
  r.quiet(15);
  assert.equal(r.captions(), "Oui. Bien.");
  assert.equal(r.events.at(-1).type, "end");
});

test("a packet stall and subsequent silence share one bounded continuation window", async t => {
  const r = await readout(t, "Oui. Bien.");
  r.text("Oui.");
  r.play(10);
  t.mock.timers.tick(1400);
  r.text(" Bien.");
  r.quiet(14);
  assert.ok(!r.events.some(e => e.type === "end"));
  t.mock.timers.tick(80);
  assert.equal(r.events.at(-1).type, "end");
  assert.equal(r.captions(), "Oui.");
  r.play(2);
  assert.equal(r.events.at(-1).type, "end");
});

test("GPT voice can resume after a packet stall and disconnect cancels the pending finish", async t => {
  const r = await readout(t, "Oui. Bien.");
  r.text("Oui.");
  r.play(10);
  t.mock.timers.tick(1500);
  r.text(" Bien.");
  assert.equal(r.captions(), "Oui.");
  r.play(10);
  assert.equal(r.captions(), "Oui. Bien.");
  r.voice.close();
  t.mock.timers.tick(5000);
  assert.ok(!r.events.some(e => e.type === "end"));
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

test("a dropped GPT socket reconnects and still reads the reply it lost", async t => {
  const { sent, socket, next, incoming, events, connect, emit } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  voice.speech();
  voice.audio(new Uint8Array(6400).fill(7).buffer);
  await voice.pause();
  socket.readyState = 3;
  socket.dispatchEvent(new Event("close"));
  await tick();
  assert.equal(connect.mock.calls.filter(c => c.arguments[0] !== "https://api.openai.com/v1/responses").length, 2);
  assert.deepEqual(next.sent, [sent[0]]);
  assert.equal(events.filter(e => e.type === "error").length, 0);
  next.incoming({ type: "session.started" });
  assert.equal(events.at(-1).type, "status");
  t.mock.timers.tick(6000);
  assert.equal(next.sent.filter(m => m.content?.includes("<say>Très bien !</say>")).length, 1);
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

test("a quiet learner gets a text-only invitation that still reads aloud", async t => {
  const { incoming, emit, events, requests, sent } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  assert.equal(await voice.nudge(), true);
  assert.equal(requests.length, 1);
  const content = requests[0].input.at(-1).content;
  assert.deepEqual(content.map(c => c.type), ["input_text", "input_text"]);
  assert.match(content[1].text, /quiet/);
  assert.match(sent.at(-1).content, /<say>Très bien !<\/say>/);
  assert.equal(events.filter(e => e.type === "caption").length, 0);
  assert.deepEqual(requests[0].input.filter(m => m.role === "assistant"), []);
  voice.close();
});

test("an opening greeting asks for one short hello instead of the quiet wording", async t => {
  const { incoming, emit, requests, sent } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  assert.equal(await voice.nudge(true), true);
  const content = requests[0].input.at(-1).content;
  assert.match(content[1].text, /Greet/);
  assert.match(sent.at(-1).content, /<say>Très bien !<\/say>/);
  voice.close();
});

test("a nudge never runs during a turn, inside a readout or without GPT-Live", async t => {
  const { incoming, emit, events, requests } = service(t);
  const voice = await openVoice({ OPENAI_API_KEY: "example" }, "openai", emit, true);
  incoming({ type: "session.started" });
  voice.start();
  voice.speech();
  voice.audio(new Uint8Array(6400).fill(9).buffer);
  const pending = voice.pause();
  assert.equal(await voice.nudge(), false);
  await pending;
  assert.equal(requests.length, 1);
  incoming({ type: "session.output_audio.delta", delta: btoa("ÿ".repeat(800)) });
  assert.equal(await voice.nudge(), false);
  assert.equal(requests.length, 1);
  voice.close();
});

test("a Gemini invitation is a short text turn, never one on top of a reply", async t => {
  const { incoming, emit, sent, requests } = service(t);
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
  assert.equal(requests.length, 0);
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
  t.mock.timers.tick(6000);
  assert.ok(!events.some(e => e.role === "tutor"));
  t.mock.timers.tick(6000);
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
  const { connect, sent, incoming, events, emit } = service(t, "Je vois.", "sympathetic");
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
  assert.ok(!events.some(e => ["audio", "cue", "error", "mode", "status"].includes(e.type)));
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
