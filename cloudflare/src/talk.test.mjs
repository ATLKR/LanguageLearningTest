import test from "node:test";
import assert from "node:assert/strict";
import { talk } from "./talk.js";

async function connect(t, renderer, provider = "gemini", continuous = false) {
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
  const cleanup = await talk(client, { GEMINI_API_KEY: "example", OPENAI_API_KEY: "example" },
    provider, renderer, finish, continuous);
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

test("GPT starts responding during microphone input and discards late mobile samples", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai");
  assert.deepEqual(client.sent, [{ type: "ready", rate: 16000 }]);
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "reply", "audio"]);
  const count = upstream.sent.length;
  client.push(new ArrayBuffer(1280));
  client.push({ type: "end" });
  assert.equal(upstream.sent.length, count);
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\0".repeat(25600)) });
  await tick();
  assert.equal(client.sent.at(-1).type, "end");
  assert.equal(finish.mock.callCount(), 0);
});

test("continuous input stays open through reply, interruption, silence and turn end until mute", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai", true);
  upstream.push({ type: "session.output_audio.delta", delta: "AP8=" });
  client.push({ type: "interrupt" });
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "audio", "interrupt"]);
  client.push(new ArrayBuffer(1280));
  upstream.push({ type: "session.output_audio.delta", delta: btoa("\0".repeat(25600)) });
  assert.equal(client.sent.at(-1).type, "end");
  t.mock.timers.tick(61000);
  client.push(new ArrayBuffer(1280));
  client.push({ type: "end" });
  client.push(new ArrayBuffer(1280));
  client.push({ type: "start" });
  client.push(new ArrayBuffer(1280));
  assert.equal(upstream.sent.filter(e => e.audio && atob(e.audio).length === 1280).length, 4);
  assert.equal(finish.mock.callCount(), 0);
  for (let i = 0; i < 31000; i++) {
    t.mock.timers.tick(40);
    client.push(new ArrayBuffer(2));
  }
  assert.equal(finish.mock.callCount(), 0);
  client.push({ type: "stop" });
  assert.equal(finish.mock.callCount(), 1);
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

test("provider interruption drops the canceled batch and keeps Gemini automatic input active", async t => {
  const render = t.mock.fn(async data => [atob(data)]);
  const { client, upstream } = await connect(t, { render }, "gemini", true);
  assert.equal(upstream.sent[0].setup.realtimeInputConfig.automaticActivityDetection.disabled, false);
  upstream.push({ serverContent: { modelTurn: { parts: [part("ab")] } } });
  upstream.push({ serverContent: { interrupted: true, turnComplete: true } });
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "audio", "interrupt"]);
  assert.deepEqual(client.sent.at(-1), { type: "interrupt" });
  client.push(new ArrayBuffer(1280));
  upstream.push({ serverContent: { modelTurn: { parts: [part("cd")] }, turnComplete: true } });
  await tick();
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
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "audio", "interrupt", "status", "audio"]);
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
