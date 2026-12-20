import test from "node:test";
import assert from "node:assert/strict";
import { talk, talkWebRTC } from "./talk.js";

async function connect(t, renderer, provider = "gemini", continuous = false, extra, learner = "learner-a", remember = false) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  function socket() {
    return Object.assign(new EventTarget(), {
      readyState: 1, sent: [], accept() {},
      close() { this.readyState = 3; },
      send(value) { this.sent.push(JSON.parse(value)); },
      push(value) {
        const data = value instanceof ArrayBuffer ? value : JSON.stringify(value);
        this.dispatchEvent(new MessageEvent("message", { data }));
      },
    });
  }
  const client = socket(), upstream = socket();
  t.mock.method(globalThis, "fetch", async () => ({ status: 101, webSocket: upstream }));
  const finish = t.mock.fn(() => client.close());
  const cleanup = await talk(client, { GEMINI_API_KEY: "example", OPENAI_API_KEY: "example", ...extra },
    provider, renderer, finish, continuous, undefined, "", learner, remember);
  t.after(cleanup);
  upstream.push(provider === "openai" ? { type: "session.started" } : { setupComplete: {} });
  client.push({ type: "start" });
  client.push(new ArrayBuffer(1280));
  return { client, upstream, finish, cleanup };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const part = data => ({ inlineData: { data: btoa(data) } });

test("audio, captions and end precede serial GPU results keyed to the first packet of each batch", async t => {
  const lengths = [];
  let busy = false;
  const { client, upstream, finish } = await connect(t, {
    async render(data, rate, reset) {
      assert.equal(busy, false);
      assert.equal(rate, 24000);
      busy = true;
      await Promise.resolve();
      busy = false;
      lengths.push([atob(data).length, reset]);
      return [[0.1, 0.2]];
    },
  });
  assert.deepEqual(client.sent, [{ type: "ready", rate: 24000, gpu: true }]);
  client.push({ type: "end" });
  const a = "a".repeat(1200), b = "b".repeat(7880);
  upstream.push({ serverContent: { modelTurn: { parts: [part(a), part(b)] } } });
  upstream.push({ serverContent: { outputTranscription: { text: "Bon !" }, turnComplete: true } });
  const packets = client.sent.filter(m => m.type === "audio");
  assert.equal(packets.map(p => atob(p.data)).join(""), a+b);
  assert.deepEqual(packets.map(p => p.id), [1, 2, 3]);
  assert.ok(packets.every(p => !p.frames));
  assert.equal(client.sent.find(m => m.role === "tutor").text, "Bon !");
  assert.equal(client.sent.at(-1).type, "end");
  await tick();
  assert.deepEqual(lengths, [[7680, true], [1400, false]]);
  assert.deepEqual(client.sent.filter(m => m.type === "frames"), [
    { type: "frames", id: 1, frames: [[0.1, 0.2]], fps: 25 },
    { type: "frames", id: 3, frames: [[0.1, 0.2]], fps: 25 },
  ]);
  assert.equal(finish.mock.callCount(), 0);
  client.push({ type: "start" });
  assert.deepEqual(upstream.sent.at(-1), { realtimeInput: { activityStart: {} } });
  client.push({ type: "stop" });
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(upstream.readyState, 3);
});

test("GPT streams mic PCM directly, forwards native audio and cues, and discards late microphone samples", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai");
  assert.deepEqual(client.sent, [{ type: "ready", rate: 16000 }]);
  assert.equal(upstream.sent[0].type, "session.start");
  assert.equal(upstream.sent[0].session.model, "gpt-live-1.2");
  assert.equal(upstream.sent[1].type, "session.input_audio.append");
  assert.equal(atob(upstream.sent[1].audio).length, 1280);
  client.push({ type: "end" });
  const beforeLate = upstream.sent.length;
  client.push(new ArrayBuffer(1280));
  assert.equal(upstream.sent.length, beforeLate);
  upstream.push({
    type: "response.event",
    event: {
      type: "response.output_item.done",
      item: {
        type: "function_call", call_id: "cue_1", name: "avatar_cue",
        arguments: JSON.stringify({ expression: "smile", gesture: "wave" }),
      },
    },
  });
  assert.deepEqual(client.sent.at(-1), { type: "cue", expression: "smile", gesture: "wave" });
  assert.equal(upstream.sent.at(-2).type, "response.item.create");
  assert.deepEqual(upstream.sent.at(-1), { type: "response.create" });
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.equal(client.sent.at(-1).type, "audio");
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\0".repeat(38400)) });
  assert.equal(client.sent.at(-1).type, "end");
  assert.equal(client.sent.filter(e => e.type === "cue").length, 1);
  assert.equal(finish.mock.callCount(), 0);
});

test("Gemini forwards only validated, attached avatar cues and acknowledges each call", async t => {
  const { client, upstream } = await connect(t, null, "gemini", true);
  const fn = upstream.sent[0].setup.tools.flatMap(tool => tool.functionDeclarations || []).find(x => x.name === "show_cue");
  assert.ok(fn.parameters.properties.gesture.enum.includes("two"));
  const args = { expression: "surprised", gesture: "two" };
  const call = { id: "a", name: "show_cue", args };
  upstream.push({ toolCall: { functionCalls: [call, call,
    { ...call, id: "b", args: { ...args, gesture: "four" } },
    { ...call, id: "c", args: { ...args, extra: "ignored" } },
    { ...call, id: "d" }] }, toolCallCancellation: { ids: ["d"] } });
  const replies = upstream.sent.at(-1).toolResponse.functionResponses;
  assert.deepEqual(replies.map(r => r.id), ["a", "b", "c"]);
  assert.equal(replies[0].response.result, "ok");
  assert.ok(replies[1].response.error && replies[2].response.error);
  client.detached = true;
  upstream.push({ toolCall: { functionCalls: [{ ...call, id: "e" }] } });
  assert.deepEqual(client.sent.filter(e => e.type === "cue"), [{ type: "cue", ...args }]);
});

test("continuous input stays open through reply, interruption, silence and turn end until mute", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai", true);
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.equal(client.sent.at(-1).type, "audio");
  client.push({ type: "interrupt" });
  assert.deepEqual(client.sent.at(-1), { type: "interrupt", ack: true });
  client.push(new ArrayBuffer(1280));
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.equal(client.sent.at(-1).type, "interrupt");
  t.mock.timers.tick(61000);
  client.push(new ArrayBuffer(1280));
  client.push({ type: "end" });
  const mutedCount = upstream.sent.length;
  client.push(new ArrayBuffer(1280));
  assert.equal(upstream.sent.length, mutedCount);
  client.push({ type: "start" });
  const spoken = new Uint8Array(1280).fill(9).buffer;
  client.push(spoken);
  assert.deepEqual(upstream.sent.at(-1), {
    type: "session.input_audio.append", audio: btoa("\x09".repeat(1280)),
  });
  assert.equal(finish.mock.callCount(), 0);
  for (let i = 0; i < 31000; i++) {
    t.mock.timers.tick(40);
    client.push(new ArrayBuffer(2));
  }
  assert.equal(finish.mock.callCount(), 0);
  client.push({ type: "stop" });
  assert.equal(finish.mock.callCount(), 1);
});

test("GPT forwards only validated, attached avatar cues and enforces the 30-second reply cut", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai", true);
  const call = (call_id, args, name = "avatar_cue") => upstream.push({
    type: "response.event",
    event: {
      type: "response.output_item.done",
      item: { type: "function_call", call_id, name, arguments: JSON.stringify(args) },
    },
  });
  call("a", { expression: "surprised", gesture: "two" });
  call("b", { expression: "surprised", gesture: "four" });
  call("c", { expression: "surprised", gesture: "two", extra: true });
  client.detached = true;
  call("d", { expression: "smile", gesture: "wave" });
  client.detached = false;
  assert.deepEqual(client.sent.filter(e => e.type === "cue"), [{ type: "cue", expression: "surprised", gesture: "two" }]);
  // A GPT reply past 30 seconds is cut without ending the lesson, and stale tail is dropped.
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\xff\x7f".repeat(30 * 16000)) });
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.deepEqual(client.sent.at(-1), { type: "interrupt", ack: true });
  assert.ok(client.sent.some(e => e.type === "status" && /30초/.test(e.message)));
  const count = client.sent.filter(e => e.type === "audio").length;
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.equal(client.sent.filter(e => e.type === "audio").length, count);
  assert.equal(finish.mock.callCount(), 0);
});

test("phone detach stops silence keepalive, interrupts active GPT speech and ignores camera frames without losing voice", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai", true);
  client.push({ type: "camera", enabled: true });
  client.push({ type: "video", data: "/9j/2Q==" });
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  client.detached = true;
  client.dispatchEvent(new Event("detach"));
  assert.equal(upstream.sent.at(-1).type, "session.instructions.append");
  const count = upstream.sent.length;
  t.mock.timers.tick(1000);
  assert.equal(upstream.sent.length, count);
  client.detached = false;
  t.mock.timers.tick(80);
  assert.equal(upstream.sent.length, count + 1);
  assert.equal(upstream.sent.at(-1).type, "session.input_audio.append");
  client.push({ type: "start" });
  client.push(new ArrayBuffer(512));
  assert.equal(atob(upstream.sent.at(-1).audio).length, 512);
  assert.equal(finish.mock.callCount(), 0);
});

test("Gemini shares only opted-in JPEG frames, at most once a second, independently of mute", async t => {
  const { client, upstream, finish } = await connect(t, null, "gemini", true);
  assert.equal(upstream.sent[0].setup.model, "models/gemini-4-live");
  const frame = { type: "video", data: "/9j/2Q==" };
  const video = () => upstream.sent.filter(e => e.realtimeInput?.video);
  client.push(frame);
  client.push({ type: "camera", enabled: true });
  for (const data of [false, "broken", "/9j/!", "/9j/AA==", btoa("\xff\xd8\xff" + "x".repeat(49150) + "\xff\xd9")]) {
    client.push({ type: "video", data });
  }
  assert.equal(video().length, 0);
  client.push(frame);
  t.mock.timers.tick(999);
  client.push(frame);
  assert.deepEqual(video(), [{ realtimeInput: { video: { mimeType: "image/jpeg", data: frame.data } } }]);
  client.push({ type: "end" });
  t.mock.timers.tick(1);
  client.push(frame);
  client.push({ type: "camera", enabled: false });
  t.mock.timers.tick(1000);
  client.push(frame);
  assert.equal(video().length, 2);
  upstream.push({ toolCall: { functionCalls: [{ id: "1", name: "set_mode", args: { mode: "immersion" } }] } });
  assert.deepEqual(client.sent.at(-1), { type: "mode", mode: "immersion" });
  assert.equal(upstream.sent.at(-1).toolResponse.functionResponses[0].id, "1");
  assert.equal(finish.mock.callCount(), 0);
});

test("barge-in invalidates rendering, pending work and partial audio without resetting packet IDs", async t => {
  let release;
  const inputs = [];
  const render = (data, rate, reset) => {
    inputs.push([atob(data), reset]);
    return new Promise(resolve => { release = resolve; });
  };
  const { client, upstream } = await connect(t, { render }, "gemini", true);
  const speak = data => upstream.push({ serverContent: { modelTurn: { parts: [part(data)] } } });
  speak("x".repeat(15362));
  await tick();
  client.push({ type: "interrupt" });
  assert.deepEqual(client.sent.at(-1), { type: "interrupt", ack: true });
  client.push(new ArrayBuffer(1280));
  assert.ok(upstream.sent.at(-1).realtimeInput.audio);
  speak("stale!");
  upstream.push({ serverContent: { turnComplete: true } });
  speak("yz");
  upstream.push({ serverContent: { turnComplete: true } });
  release(["old"]);
  await tick();
  assert.deepEqual(inputs, [["x".repeat(7680), true], ["yz", true]]);
  release(["new"]);
  await tick();
  assert.deepEqual(client.sent.filter(e => e.type === "frames"),
    [{ type: "frames", id: 4, frames: ["new"], fps: 25 }]);
});

test("a Gemini cut follows the open reply across phone reattachment, never the next reply", async t => {
  const rendered = [];
  const { client, upstream } = await connect(t, {
    async render(data) { rendered.push(atob(data)[0]); return []; },
  }, "gemini", true);
  const push = serverContent => upstream.push({ serverContent });
  const speak = text => push({ outputTranscription: { text }, modelTurn: { parts: [part(text.repeat(7680))] } });
  const cue = gesture => upstream.push({ toolCall: { functionCalls: [
    { id: gesture, name: "show_cue", args: { expression: "smile", gesture } },
  ] } });
  for (const boundary of ["after resume", "end while away", "interrupt while away", "already ended"]) {
    speak("a");
    if (boundary === "already ended") push({ turnComplete: true });
    client.push({ type: "interrupt" });
    client.detached = true;
    client.dispatchEvent(new Event("detach"));
    if (boundary !== "already ended") speak("b");
    if (boundary === "end while away") push({ turnComplete: true });
    if (boundary === "interrupt while away") push({ interrupted: true });
    client.detached = false;
    client.push({ type: "start" });
    client.sent.length = 0;
    push({ inputTranscription: { text: "oui" } });
    if (boundary === "after resume" || boundary === "interrupt while away") {
      cue("two");
      assert.equal(upstream.sent.at(-1).toolResponse.functionResponses[0].response.result, "ok");
      upstream.push({ toolCall: { functionCalls: [{ id: "mode", name: "set_mode", args: { mode: "calm" } }] } });
      speak("c");
      push({ groundingMetadata: { groundingChunks: [{ web: { uri: "https://example.com/" } }] }, turnComplete: true });
      assert.deepEqual(client.sent.map(e => e.type), boundary === "after resume" ? ["caption", "end"] : ["caption"], boundary);
    }
    cue("wave");
    speak("d");
    push({ turnComplete: true });
    await tick();
    assert.deepEqual(rendered.splice(0), ["a", "d"], boundary);
    assert.deepEqual(client.sent.filter(e => e.type === "caption").map(e => e.text), ["oui", "d"], boundary);
    assert.equal(client.sent.filter(e => e.type === "audio").length, 1, boundary);
    assert.deepEqual(client.sent.filter(e => e.type === "cue").map(e => e.gesture), ["wave"], boundary);
  }
});

test("a connected reply past 30 seconds is cut with a notice instead of ending the lesson", async t => {
  const { client, upstream, finish } = await connect(t, { render: async data => [[atob(data).length]] }, "gemini", true);
  upstream.push({ serverContent: { modelTurn: { parts: [part("a".repeat(30 * 24000 * 2))] } } });
  await tick();
  const played = () => client.sent.filter(e => e.type === "audio").length;
  assert.ok(played() > 1);
  // The provider keeps streaming for one more packet after the cut.
  upstream.push({ serverContent: { modelTurn: { parts: [part("bc")] } } });
  await tick();
  assert.deepEqual(client.sent.at(-1), { type: "interrupt", ack: true });
  assert.ok(client.sent.some(e => e.type === "status" && /30초/.test(e.message)));
  // Nothing from the cut story is played late, and the lesson is still open.
  const cut = played();
  assert.equal(finish.mock.callCount(), 0);
  assert.equal(upstream.readyState, 1);
  assert.equal(played(), cut);
  // The canceled answer is closed, so the next one still plays normally.
  upstream.push({ serverContent: { turnComplete: true } });
  upstream.push({ serverContent: { modelTurn: { parts: [part("cd")] } } });
  await tick();
  assert.equal(played(), cut + 1);
});

test("a muted learner still gets the Gemini greeting, a closed session does not", async t => {
  const { client, upstream, finish } = await connect(t, undefined, "gemini", true);
  client.push({ type: "end" });
  assert.ok(!upstream.sent.some(e => e.clientContent));
  client.push({ type: "nudge", greeting: true });
  const invite = upstream.sent.filter(e => e.clientContent).at(-1);
  assert.match(invite.clientContent.turns[0].parts[0].text, /^The lesson just opened\./);
  assert.equal(finish.mock.callCount(), 0);
  // Ending the lesson must not leave an invitation queued behind it.
  client.push({ type: "stop" });
  assert.equal(finish.mock.callCount(), 1);
  const sent = upstream.sent.length;
  client.push({ type: "nudge" });
  assert.equal(upstream.sent.length, sent);
});

test("provider interruption drops the canceled batch and keeps Gemini automatic input active", async t => {
  const render = t.mock.fn(async data => [atob(data)]);
  const { client, upstream } = await connect(t, { render }, "gemini", true);
  assert.equal(upstream.sent[0].setup.realtimeInputConfig.automaticActivityDetection.disabled, false);
  upstream.push({ serverContent: { modelTurn: { parts: [part("ab")] } } });
  upstream.push({ serverContent: { interrupted: true, turnComplete: true } });
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "audio", "interrupt"]);
  assert.deepEqual(client.sent.at(-1), { type: "interrupt" });
  client.push(new ArrayBuffer(1280));
  // A delayed phone cut can cross the provider boundary and the next pre-audio caption.
  upstream.push({ serverContent: { outputTranscription: { text: "Bonjour" } } });
  client.push({ type: "interrupt" });
  upstream.push({ serverContent: { modelTurn: { parts: [part("cd")] }, turnComplete: true } });
  await tick();
  assert.deepEqual(client.sent.filter(e => e.type === "caption").map(e => e.text), ["Bonjour"]);
  assert.equal(upstream.sent.filter(e => e.realtimeInput?.audio).length, 2);
  assert.deepEqual(client.sent.at(-1), { type: "frames", id: 2, frames: ["cd"], fps: 25 });
});

test("mute toggles and silence cannot accumulate more than a second of microphone burst capacity", async t => {
  const { client, finish } = await connect(t, null, "gemini", true);
  t.mock.timers.tick(5000);
  client.push(new ArrayBuffer(32000));
  client.push({ type: "end" });
  client.push({ type: "start" });
  assert.equal(finish.mock.callCount(), 0);
  client.push(new ArrayBuffer(1280));
  assert.equal(finish.mock.callCount(), 1);
  assert.match(client.sent.at(-1).message, /속도/);
});

test("bursts preserve imminent playback, bound the queue and reset after skipped batches and turns", async t => {
  const stalled = Promise.withResolvers();
  const inputs = [];
  const { client, upstream } = await connect(t, {
    async render(data, rate, reset) {
      inputs.push([atob(data)[0], reset]);
      if (inputs.length === 1) await stalled.promise;
      return [[1]];
    },
  }, "gemini", true);
  const speak = c => upstream.push({ serverContent: { modelTurn: { parts: [part(c.repeat(7680))] } } });
  for (const c of "abcdefghijklmnop") speak(c);
  assert.equal(client.sent.filter(e => e.type === "audio").length, 16);
  stalled.resolve();
  await tick();
  assert.equal(inputs.length, 13);
  assert.deepEqual(inputs.slice(0, 2), [["a", true], ["b", false]]);
  assert.deepEqual(inputs.at(-1), ["p", true]);
  upstream.push({ serverContent: { turnComplete: true } });
  speak("q");
  await tick();
  assert.deepEqual(inputs.at(-1), ["q", true]);
});

test("late GPU results skip expired work while preserving queued playback ahead of the clock", async t => {
  const stalled = Promise.withResolvers();
  const render = t.mock.fn(async () => { await stalled.promise; return [[1]]; });
  const { client, upstream } = await connect(t, { render });
  upstream.push({ serverContent: { modelTurn: { parts: [part("a".repeat(7680 * 12))] } } });
  t.mock.timers.tick(1550);
  stalled.resolve();
  await tick();
  const ids = client.sent.filter(e => e.type === "frames").map(e => e.id);
  assert.ok(ids[0] > 1 && ids[0] <= 10);
  assert.equal(ids.at(-1), 12);
  assert.equal(render.mock.calls[1].arguments[2], true);
});

test("a GPU failure falls back to voice without exposing the reason", async t => {
  const render = t.mock.fn(async () => { throw Error("private"); });
  const { client, upstream, finish } = await connect(t, { render });
  client.push({ type: "end" });
  upstream.push({ serverContent: { modelTurn: { parts: [part("ab")] }, turnComplete: true } });
  await tick();
  upstream.push({ serverContent: { modelTurn: { parts: [part("cd")] }, turnComplete: true } });
  await tick();
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "audio", "end", "status", "audio", "end"]);
  assert.equal(render.mock.callCount(), 1);
  assert.doesNotMatch(JSON.stringify(client.sent), /private/);
  assert.equal(finish.mock.callCount(), 0);
});

test("interrupting a 160 ms GPT batch cannot hide a renderer disconnect", async t => {
  const render = t.mock.fn(async () => { throw Error("private"); });
  const { client, upstream } = await connect(t, { render }, "openai", true);
  const delta = btoa("a".repeat(5120));
  upstream.push({ type: "session.output_audio.delta", delta });
  client.push({ type: "interrupt" });
  await tick();
  upstream.push({ type: "session.output_audio.delta", delta });
  assert.deepEqual(client.sent.map(e => e.type).filter(type => ["audio", "interrupt", "status"].includes(type)),
    ["audio", "interrupt", "status"]);
  assert.equal(render.mock.callCount(), 1);
  assert.deepEqual(render.mock.calls[0].arguments, [delta, 16000, true]);
});

test("disconnect cancels queued frames and all deadlines", async t => {
  let resume;
  const { client, upstream, cleanup, finish } = await connect(t, {
    render() { return new Promise(resolve => { resume = resolve; }); },
  });
  client.push({ type: "end" });
  upstream.push({ serverContent: { modelTurn: { parts: [part("ab")] }, turnComplete: true } });
  await tick();
  cleanup();
  resume(["late"]);
  await tick();
  t.mock.timers.tick(600000);
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "audio", "end"]);
  assert.equal(upstream.readyState, 3);
  assert.equal(finish.mock.callCount(), 0);
});

test("maximum microphone duration is enforced server-side", async t => {
  const { client, finish } = await connect(t);
  t.mock.timers.tick(60000);
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(client.sent.at(-1).type, "error");
});

test("misaligned PCM is rejected before upstream forwarding", async t => {
  const { client, upstream, finish } = await connect(t);
  const sent = upstream.sent.length;
  client.push(new ArrayBuffer(7));
  assert.equal(upstream.sent.length, sent);
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(client.sent.at(-1).type, "error");
});

test("a silence invitation asks GPT-Live via session.instructions.append and never ends the lesson", async t => {
  const { client, upstream, finish } = await connect(t, undefined, "openai", true);
  client.push({ type: "nudge" });
  const invites = () => upstream.sent.filter(m => m.type === "session.instructions.append");
  assert.equal(invites().length, 1);
  assert.match(invites()[0].content, /^The learner has been quiet\./);
  assert.equal(finish.mock.callCount(), 0);
  // While muted (idle), a nudge is also accepted without ending the lesson.
  client.push({ type: "end" });
  client.push({ type: "nudge" });
  assert.equal(invites().length, 2);
  assert.equal(finish.mock.callCount(), 0);
});

test("an opening greeting reaches GPT-Live with its own wording", async t => {
  const { client, upstream, finish } = await connect(t, undefined, "openai", true);
  client.push({ type: "end" });
  client.push({ type: "nudge", greeting: true });
  const invite = upstream.sent.filter(m => m.type === "session.instructions.append").at(-1);
  assert.match(invite.content, /^The lesson just opened\./);
  assert.equal(finish.mock.callCount(), 0);
});

test("the previous lesson's last lines reach GPT-Live session.start, and a finished turn is stored", async t => {
  const stored = [];
  const memory = [{ role: "user", content: "Hier j'ai mangé une baguette" }, { role: "assistant", content: "Ah, une baguette !" }];
  const read = [];
  const { upstream } = await connect(t, undefined, "openai", true, {
    KV: { get: async key => { read.push(key); return JSON.stringify(memory); },
      put: async (key, value) => stored.push([key, value]) },
  }, "learner-a", true);
  const start = upstream.sent[0];
  assert.equal(start.type, "session.start");
  assert.match(start.session.instructions, /Learner: Hier j'ai mangé une baguette/);
  assert.match(start.session.instructions, /Camille: Ah, une baguette !/);
  // A finished reply persists the updated transcript for the next call.
  upstream.push({ type: "session.input_transcript.delta", delta: "Salut Camille" });
  upstream.push({ type: "session.output_transcript.delta", delta: "Bonjour !" });
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\xff\x7f".repeat(800)) });
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\u0000".repeat(64000)) });
  t.mock.timers.tick(1500);
  await tick();
  // Both the read and the write belong to this learner, not to a shared key.
  assert.deepEqual(read.filter(key => key.startsWith("memory:")), ["memory:v2:learner-a"]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0][0], "memory:v2:learner-a");
  const saved = JSON.parse(stored[0][1]);
  assert.deepEqual(saved.slice(-2), [
    { role: "user", content: "Salut Camille" },
    { role: "assistant", content: "Bonjour !" },
  ]);
  assert.ok(saved.length <= 12);
});

// The record switch is off unless the learner turns it on: nothing is read
// back, nothing is written, and an earlier copy is deleted when the call opens.
test("with the record switch off nothing is read back or kept", async t => {
  const read = [], stored = [], cleared = [];
  const { upstream } = await connect(t, undefined, "openai", true, {
    KV: { get: async key => { read.push(key); return JSON.stringify([{ role: "user", content: "old" }]); },
      put: async (key, value) => stored.push([key, value]),
      delete: async key => cleared.push(key) },
  }, "learner-a");
  assert.deepEqual(cleared, ["memory:v2:learner-a"]);
  assert.deepEqual(read.filter(key => key.startsWith("memory:")), []);
  upstream.push({ type: "session.output_audio.delta", delta: btoa("y".repeat(800)) });
  upstream.push({ type: "session.output_transcript.delta", delta: "Bonjour !" });
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\0".repeat(64000)) });
  t.mock.timers.tick(1500);
  await tick();
  assert.deepEqual(stored, []);
});

test("talkWebRTC enforces daily cap before negotiation and cuts off mid-session with server-side DELETE", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const kvStore = new Map();
  const KV = {
    get: async key => kvStore.get(key) ?? null,
    put: async (key, value) => kvStore.set(key, value),
    delete: async key => kvStore.delete(key),
  };
  const makeClient = () => Object.assign(new EventTarget(), {
    readyState: 1, sent: [], accept() {},
    close() { this.readyState = 3; },
    send(value) { this.sent.push(JSON.parse(value)); },
    push(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); },
  });

  // 1. Exhausted daily cap refuses before sending webrtc_init or calling OpenAI.
  const fetchCalls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    fetchCalls.push({ url, method: init.method });
    return Response.json({
      session: { id: "live_cap_1" },
      transport: { type: "webrtc", sdp: "v=0\r\na=answer\r\n" },
    }, { status: 201 });
  });
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(Date.now()));
  kvStore.set("usage:v1:" + today, JSON.stringify({ voiceSeconds: 1800, writing: 0 }));

  const c1 = makeClient();
  const finish1 = t.mock.fn(() => c1.close());
  const h1 = await talkWebRTC(c1, { OPENAI_API_KEY: "sk-test", KV }, null, finish1, undefined, "b1", "owner", false);
  t.after(h1.cleanup);
  assert.equal(finish1.mock.callCount(), 1);
  assert.equal(c1.sent.at(-1).type, "error");
  assert.equal(c1.sent.at(-1).code, "daily_cap");
  assert.equal(fetchCalls.length, 0);

  // 2. Remaining 90s: negotiate succeeds, then timer fires at 90s -> error + DELETE + usage recorded.
  kvStore.set("usage:v1:" + today, JSON.stringify({ voiceSeconds: 1710, writing: 0 }));
  const c2 = makeClient();
  const finish2 = t.mock.fn(() => c2.close());
  const h2 = await talkWebRTC(c2, { OPENAI_API_KEY: "sk-test", KV }, null, finish2, undefined, "b1", "owner", false);
  t.after(h2.cleanup);
  assert.equal(c2.sent[0].type, "webrtc_init");
  assert.equal(c2.sent[0].remainingSeconds, 90);
  const answer = await h2.negotiate("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n");
  assert.equal(answer.sessionId, "live_cap_1");
  assert.equal(answer.remainingSeconds, 90);
  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].method, "POST");

  t.mock.timers.tick(89999);
  assert.equal(finish2.mock.callCount(), 0);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(finish2.mock.callCount(), 1);
  assert.equal(c2.sent.at(-1).type, "error");
  assert.equal(c2.sent.at(-1).code, "daily_cap");
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[1].method, "DELETE");
  assert.match(fetchCalls[1].url, /\/live_cap_1$/);
  const updated = JSON.parse(kvStore.get("usage:v1:" + today));
  assert.equal(updated.voiceSeconds, 1800);
});

test("talkWebRTC drives Colab GPU lipsync, persists opt-in memory, and supports pre-start WS fallback", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const kvStore = new Map();
  const KV = {
    get: async key => kvStore.get(key) ?? null,
    put: async (key, value) => kvStore.set(key, value),
    delete: async key => kvStore.delete(key),
  };
  const renderCalls = [];
  const renderer = {
    async render(pcm, rate, reset) {
      renderCalls.push([atob(pcm).length, rate, reset]);
      return ["frame1", "frame2"];
    },
  };
  const client = Object.assign(new EventTarget(), {
    readyState: 1, sent: [], accept() {},
    close() { this.readyState = 3; },
    send(value) { this.sent.push(JSON.parse(value)); },
    push(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); },
  });
  const finish = t.mock.fn(() => client.close());
  const fallback = t.mock.fn();
  const handle = await talkWebRTC(
    client, { OPENAI_API_KEY: "sk-test", KV }, renderer, finish, undefined, "a1", "owner", true, fallback,
  );
  t.after(handle.cleanup);
  assert.equal(client.sent[0].type, "webrtc_init");
  assert.equal(client.sent[0].gpu, true);

  client.push({ type: "webrtc_started" });
  assert.deepEqual(client.sent.at(-1), { type: "webrtc_ready", gpu: true });

  // Tapped 80 ms PCM batch is rendered on Colab GPU and returned as 25 fps frames.
  const pcm80 = btoa("a".repeat(2560));
  client.push({ type: "lipsync", id: 1, data: pcm80, reset: true });
  await tick();
  assert.deepEqual(renderCalls, [[2560, 16000, true]]);
  assert.deepEqual(client.sent.at(-1), { type: "frames", id: 1, frames: ["frame1", "frame2"], fps: 25 });

  // Turn memory is saved when remember=true.
  client.push({ type: "turn", user: "Bonjour !", assistant: "Salut !" });
  await tick();
  assert.deepEqual(JSON.parse(kvStore.get("memory:v2:owner")), [
    { role: "user", content: "Bonjour !" },
    { role: "assistant", content: "Salut !" },
  ]);

  // After webrtc_started, fallback_ws is no longer allowed (cannot reopen session mid-call).
  client.push({ type: "fallback_ws" });
  assert.equal(fallback.mock.callCount(), 0);
  assert.equal(finish.mock.callCount(), 1);

  // Before webrtc_started, fallback_ws invokes onFallback cleanly without calling finish.
  const c2 = Object.assign(new EventTarget(), {
    readyState: 1, sent: [], accept() {}, close() { this.readyState = 3; },
    send(value) { this.sent.push(JSON.parse(value)); },
    push(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); },
  });
  const finish2 = t.mock.fn(), fallback2 = t.mock.fn();
  const h2 = await talkWebRTC(c2, { OPENAI_API_KEY: "sk-test", KV }, renderer, finish2, undefined, "a1", "owner", false, fallback2);
  t.after(h2.cleanup);
  c2.push({ type: "fallback_ws" });
  assert.equal(fallback2.mock.callCount(), 1);
  assert.equal(finish2.mock.callCount(), 0);
});

test("talkWebRTC terminates upstream via DELETE and records usage on webrtc_closed, and blocks detached negotiation", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const kvStore = new Map();
  const KV = {
    get: async key => kvStore.get(key) ?? null,
    put: async (key, value) => kvStore.set(key, value),
    delete: async key => kvStore.delete(key),
  };
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(Date.now()));
  const makeClient = () => Object.assign(new EventTarget(), {
    readyState: 1, detached: false, sent: [], accept() {},
    close() { this.readyState = 3; },
    send(value) { this.sent.push(JSON.parse(value)); },
    push(value) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(value) })); },
  });

  // 1. Spoofed or real webrtc_closed ALWAYS sends DELETE upstream and records elapsed seconds.
  const calls = [];
  let pendingPost = null;
  let nextId = 1;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, method: init.method });
    if (init.method === "POST") {
      if (pendingPost) return pendingPost.promise;
      return Response.json({
        session: { id: "live_sec_" + nextId++ },
        transport: { type: "webrtc", sdp: "v=0\r\na=answer\r\n" },
      }, { status: 201 });
    }
    return new Response(null, { status: 204 });
  });

  const c1 = makeClient();
  const finish1 = t.mock.fn(() => c1.close());
  const h1 = await talkWebRTC(c1, { OPENAI_API_KEY: "sk-test", KV }, null, finish1, undefined, "a1", "owner", false);
  t.after(h1.cleanup);
  const tok1 = c1.sent[0].token;
  await h1.negotiate("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n");
  t.mock.timers.tick(45000);
  c1.push({ type: "webrtc_closed" });
  await tick();
  await tick();
  assert.equal(calls.at(-1).method, "DELETE");
  assert.match(calls.at(-1).url, /\/live_sec_1$/);
  assert.equal(JSON.parse(kvStore.get("usage:v1:" + today)).voiceSeconds, 45);

  // 2. Detaching BEFORE negotiation invalidates the token and refuses POST without touching OpenAI.
  const callsBeforeDetach = calls.length;
  c1.detached = true;
  c1.dispatchEvent(new Event("detach"));
  assert.equal(h1.matchesToken(tok1), false);
  await assert.rejects(
    h1.negotiate("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n"),
    err => err.status === 409 && err.code === "session_closed",
  );
  assert.equal(calls.length, callsBeforeDetach);

  // 3. Reattaching issues a fresh token; detaching DURING in-flight POST invalidates and DELETEs the orphan session.
  c1.detached = false;
  await h1.reinit();
  const tok2 = c1.sent.at(-1).token;
  assert.notEqual(tok2, tok1);
  assert.equal(h1.matchesToken(tok2), true);

  pendingPost = Promise.withResolvers();
  const inFlight = h1.negotiate("v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n");
  await tick();
  c1.detached = true;
  c1.dispatchEvent(new Event("detach"));
  assert.equal(h1.matchesToken(tok2), false);
  pendingPost.resolve(Response.json({
    session: { id: "live_orphan_99" },
    transport: { type: "webrtc", sdp: "v=0\r\na=answer\r\n" },
  }, { status: 201 }));
  pendingPost = null;
  await assert.rejects(inFlight, err => err.status === 409 && err.code === "session_closed");
  await tick();
  assert.equal(calls.at(-1).method, "DELETE");
  assert.match(calls.at(-1).url, /\/live_orphan_99$/);
});
