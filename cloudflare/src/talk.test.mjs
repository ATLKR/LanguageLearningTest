import test from "node:test";
import assert from "node:assert/strict";
import { talk } from "./talk.js";

async function connect(t, renderer, provider = "gemini", continuous = false, analyze, extra, learner = "learner-a", remember = false) {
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
  const turns = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (url !== "https://api.openai.com/v1/responses") return { status: 101, webSocket: upstream };
    turns.push(JSON.parse(init.body));
    if (analyze) return analyze(init.signal);
    return Response.json({ status: "completed", output: [{
      type: "function_call", name: "teach", call_id: "reply",
      arguments: JSON.stringify({ mode: "conversation", transcript: "Salut", speech: "Bonjour !", expression: "smile", gesture: "wave" }),
    }] });
  });
  const finish = t.mock.fn(() => client.close());
  const cleanup = await talk(client, { GEMINI_API_KEY: "example", OPENAI_API_KEY: "example", ...extra },
    provider, renderer, finish, continuous, undefined, "", learner, remember);
  t.after(cleanup);
  upstream.push(provider === "openai" ? { type: "session.started" } : { setupComplete: {} });
  client.push({ type: "start" });
  client.push(new ArrayBuffer(1280));
  return { client, upstream, finish, cleanup, turns };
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

test("GPT speaks only after a completed Astra turn and discards late microphone samples", async t => {
  const { client, upstream, finish, turns } = await connect(t, null, "openai");
  assert.deepEqual(client.sent, [{ type: "ready", rate: 16000 }]);
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.equal(client.sent.length, 1);
  client.push({ type: "end" });
  client.push(new ArrayBuffer(1280));
  await tick();
  assert.equal(turns.length, 1);
  assert.match(upstream.sent.at(-1).content, /<say>Bonjour !<\/say>/);
  assert.ok(!client.sent.some(e => e.type === "cue"));
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.deepEqual(client.sent.at(-2), { type: "cue", expression: "smile", gesture: "wave", withAudio: true });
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
  const { client, upstream, finish, turns } = await connect(t, null, "openai", true);
  client.push({ type: "speech" });
  client.push({ type: "pause" });
  await tick();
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
  client.push(new ArrayBuffer(1280));
  client.push({ type: "start" });
  client.push(new ArrayBuffer(1280));
  client.push({ type: "speech" });
  client.push({ type: "pause" });
  await tick();
  assert.equal(turns.length, 2);
  const clip = turns[1].input.at(-1).content.find(c => c.type === "input_audio");
  assert.equal(atob(clip.audio_url.split(",")[1]).length, 1280);
  assert.ok(!upstream.sent.some(e => e.audio && atob(e.audio).length === 1280));
  assert.equal(finish.mock.callCount(), 0);
  for (let i = 0; i < 31000; i++) {
    t.mock.timers.tick(40);
    client.push(new ArrayBuffer(2));
  }
  assert.equal(finish.mock.callCount(), 0);
  client.push({ type: "stop" });
  assert.equal(finish.mock.callCount(), 1);
});

// Holds one analysis open so a resuming utterance can cancel it mid-flight.
const never = signal => new Promise((_, reject) => {
  signal.addEventListener("abort", () => reject(new DOMException("Canceled", "AbortError")));
});
const clipBytes = turn => atob(turn.input.at(-1).content.find(c => c.type === "input_audio").audio_url.split(",")[1]).length;

test("speech resuming after a pause keeps the cancelled clip for the next analysis", async t => {
  const { client, turns } = await connect(t, null, "openai", true, never);
  client.push({ type: "speech" });
  client.push(new ArrayBuffer(1280));
  client.push({ type: "pause" });
  await tick();
  client.push({ type: "speech" });
  client.push(new ArrayBuffer(640));
  client.push({ type: "pause" });
  await tick();
  assert.equal(turns.length, 2);
  // The 8-packet pre-roll (1280) and the cancelled clip (1280) precede the resumed 640 bytes.
  assert.equal(clipBytes(turns[1]), 3200);
});

test("a pause drops the counted quiet tail before the analysis", async t => {
  const { client, turns } = await connect(t, null, "openai", true);
  client.push({ type: "speech" });
  client.push(new ArrayBuffer(1280));
  for (let i = 0; i < 9; i++) client.push(new ArrayBuffer(1280));
  client.push({ type: "pause", silence: 9 });
  await tick();
  assert.equal(turns.length, 1);
  // Nine quiet packets, two kept as the tail. The pre-roll and the first packet stay.
  assert.equal(clipBytes(turns[0]), 5120);
});

test("a cut drops the cancelled clip instead of analyzing it later", async t => {
  const { client, turns } = await connect(t, null, "openai", true, never);
  client.push({ type: "speech" });
  client.push(new ArrayBuffer(1280));
  client.push({ type: "pause" });
  await tick();
  client.push({ type: "interrupt" });
  client.push({ type: "speech" });
  client.push(new ArrayBuffer(640));
  client.push({ type: "pause" });
  await tick();
  assert.equal(turns.length, 2);
  assert.equal(clipBytes(turns[1]), 640);
});

test("phone detach discards an unfinished Astra turn and its camera frames without losing voice", async t => {
  const { client, upstream, turns, finish } = await connect(t, null, "openai", true);
  client.push({ type: "camera", enabled: true });
  client.push({ type: "video", data: "/9j/2Q==" });
  client.push({ type: "speech" });
  client.detached = true;
  client.dispatchEvent(new Event("detach"));
  const count = upstream.sent.length;
  t.mock.timers.tick(1000);
  assert.equal(upstream.sent.length, count);
  client.detached = false;
  t.mock.timers.tick(80);
  assert.equal(upstream.sent.length, count + 1);
  await tick();
  assert.equal(turns.length, 0);
  client.push({ type: "start" });
  client.push(new ArrayBuffer(512));
  client.push({ type: "speech" });
  client.push({ type: "pause" });
  await tick();
  assert.equal(turns.length, 1);
  const content = turns[0].input.at(-1).content;
  assert.ok(!content.some(item => item.type === "input_image"));
  assert.equal(atob(content.find(item => item.type === "input_audio").audio_url.split(",")[1]).length, 512);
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
  client.push({ type: "speech" });
  client.push({ type: "pause" });
  await tick();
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

test("a dropped analysis connection costs one retry, not the learner's turn", async t => {
  let calls = 0
  const flaky = () => ++calls === 1 ? Promise.reject(new TypeError("network")) : Response.json({
    status: "completed", output: [{ type: "function_call", name: "teach", call_id: "reply",
      arguments: JSON.stringify({ mode: "conversation", transcript: "Salut", speech: "Bonjour !",
        expression: "smile", gesture: "wave" }) }],
  })
  const { client, upstream, turns } = await connect(t, null, "openai", true, flaky)
  client.push({ type: "speech" })
  client.push(new ArrayBuffer(1280))
  client.push({ type: "pause" })
  await tick()
  await tick()
  assert.equal(turns.length, 2)
  assert.ok(!client.sent.some(m => m.failedTurn))
  assert.ok(upstream.sent.some(m => m.type === "session.instructions.append"))
})

test("a silent Live session is asked once more before the reply drops to captions", async t => {
  const { client, upstream } = await connect(t, null, "openai", true)
  client.push({ type: "speech" })
  client.push(new ArrayBuffer(1280))
  client.push({ type: "pause" })
  await tick()
  const reads = () => upstream.sent.filter(m => m.type === "session.instructions.append" &&
    String(m.content).startsWith("Read exactly"))
  assert.equal(reads().length, 1)
  t.mock.timers.tick(6000)
  await tick()
  assert.equal(reads().length, 2)
  t.mock.timers.tick(6000)
  await tick()
  assert.equal(reads().length, 2)
  assert.ok(client.sent.some(m => m.failedTurn))
})

test("a silence invitation asks Astra without audio and never ends the lesson", async t => {
  const { client, turns, finish } = await connect(t, undefined, "openai", true)
  // The harness leaves one pre-roll packet, which means the learner is mid-turn.
  client.push({ type: "end" })
  client.push({ type: "start" })
  client.push({ type: "nudge" })
  await tick()
  assert.equal(turns.length, 1)
  assert.ok(!turns[0].input.at(-1).content.some(part => part.type === "input_audio"))
  assert.equal(finish.mock.callCount(), 0)
  // Outside listening an invitation is ignored, not reported as an unsupported request.
  client.push({ type: "end" })
  client.push({ type: "nudge" })
  await tick()
  assert.equal(turns.length, 1)
  assert.equal(finish.mock.callCount(), 0)
})

test("an opening greeting reaches Astra with its own wording and no clip", async t => {
  const { client, turns, finish } = await connect(t, undefined, "openai", true)
  client.push({ type: "end" })
  client.push({ type: "start" })
  client.push({ type: "nudge", greeting: true })
  await tick()
  assert.equal(turns.length, 1)
  assert.match(turns[0].input.at(-1).content[1].text, /Greet/)
  assert.ok(!turns[0].input.at(-1).content.some(part => part.type === "input_audio"))
  assert.equal(finish.mock.callCount(), 0)
})

test("the previous lesson's last lines reach Astra, and a finished turn is stored", async t => {
  const stored = [];
  const memory = [{ role: "user", content: "Hier j'ai mangé une baguette" }, { role: "assistant", content: "Ah, une baguette !" }];
  const read = [];
  const { client, turns, upstream } = await connect(t, undefined, "openai", true, undefined, {
    KV: { get: async key => { read.push(key); return JSON.stringify(memory); },
      put: async (key, value) => stored.push([key, value]) },
  }, "learner-a", true);
  client.push({ type: "end" });
  client.push({ type: "start" });
  client.push({ type: "nudge", greeting: true });
  await tick();
  assert.equal(turns.length, 1);
  // Recent learner turns carry a cache breakpoint, so the text may sit inside a part.
  const text = m => Array.isArray(m.content) ? m.content[0]?.text : m.content;
  assert.ok(turns[0].input.some(m => m.role === "user" && text(m) === "Hier j'ai mangé une baguette"));
  assert.ok(turns[0].input.some(m => m.role === "assistant" && text(m) === "Ah, une baguette !"));
  // A finished reply persists the updated transcript for the next call.
  upstream.push({ type: "session.output_audio.delta", delta: btoa("ÿ".repeat(800)) });
  upstream.push({ type: "session.output_transcript.delta", delta: "Bonjour !" });
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\u0000".repeat(64000)) });
  t.mock.timers.tick(1500);
  await tick();
  // Both the read and the write belong to this learner, not to a shared key.
  assert.deepEqual(read, ["memory:v2:learner-a"]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0][0], "memory:v2:learner-a");
  const saved = JSON.parse(stored[0][1]);
  assert.equal(saved.at(-1).content, "Bonjour !");
  assert.ok(saved.length <= 12);
});

// The record switch is off unless the learner turns it on: nothing is read
// back, nothing is written, and an earlier copy is deleted when the call opens.
test("with the record switch off nothing is read back or kept", async t => {
  const read = [], stored = [], cleared = [];
  const { client, upstream } = await connect(t, undefined, "openai", true, undefined, {
    KV: { get: async key => { read.push(key); return JSON.stringify([{ role: "user", content: "old" }]); },
      put: async (key, value) => stored.push([key, value]),
      delete: async key => cleared.push(key) },
  }, "learner-a");
  assert.deepEqual(cleared, ["memory:v2:learner-a"]);
  assert.deepEqual(read, []);
  client.push({ type: "end" });
  client.push({ type: "start" });
  client.push({ type: "nudge", greeting: true });
  await tick();
  upstream.push({ type: "session.output_audio.delta", delta: btoa("y".repeat(800)) });
  upstream.push({ type: "session.output_transcript.delta", delta: "Bonjour !" });
  upstream.push({ type: "session.output_audio.delta", delta: btoa("".repeat(64000)) });
  t.mock.timers.tick(1500);
  await tick();
  assert.deepEqual(stored, []);
});
