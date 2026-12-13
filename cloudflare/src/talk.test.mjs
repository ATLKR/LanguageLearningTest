import test from "node:test";
import assert from "node:assert/strict";
import { talk } from "./talk.js";

async function connect(t, renderer, provider = "gemini") {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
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
    provider, renderer, finish);
  t.after(cleanup);
  upstream.push(provider === "openai" ? { type: "session.started" } : { setupComplete: {} });
  client.push({ type: "start" });
  client.push(new ArrayBuffer(1280));
  return { client, upstream, finish, cleanup };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const part = data => ({ inlineData: { data: btoa(data) } });

test("serial GPU rendering preserves 24k PCM across chunks, final captions and partial seconds", async t => {
  const lengths = [];
  let busy = false;
  const { client, upstream, finish } = await connect(t, {
    idle: "still",
    async render(data, rate) {
      assert.equal(busy, false);
      assert.equal(rate, 24000);
      busy = true;
      await Promise.resolve();
      busy = false;
      lengths.push(atob(data).length);
      return ["frame"];
    },
  });
  assert.deepEqual(client.sent, [{ type: "ready", idle: "still", rate: 24000 }]);
  client.push({ type: "end" });
  const a = "a".repeat(1200), b = "b".repeat(96200);
  upstream.push({ serverContent: { modelTurn: { parts: [part(a), part(b)] } } });
  upstream.push({ serverContent: { outputTranscription: { text: "Bon !" }, turnComplete: true } });
  await tick();
  assert.deepEqual(lengths, [48000, 48000, 1400]);
  const packets = client.sent.filter(m => m.type === "audio");
  assert.equal(packets.map(p => atob(p.data)).join(""), a+b);
  assert.ok(packets.every(p => p.fps === 15 && p.frames[0] === "frame"));
  assert.equal(client.sent.find(m => m.role === "tutor").text, "Bon !");
  assert.equal(client.sent.at(-1).type, "end");
  assert.equal(finish.mock.callCount(), 0);
  client.push({ type: "start" });
  assert.deepEqual(upstream.sent.at(-1), { realtimeInput: { activityStart: {} } });
  client.push({ type: "stop" });
  assert.equal(finish.mock.callCount(), 1);
  assert.equal(upstream.readyState, 3);
});

test("GPT starts responding during microphone input and discards late mobile samples", async t => {
  const { client, upstream, finish } = await connect(t, null, "openai");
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

test("a GPU failure closes once and never sends the private reason or a false turn end", async t => {
  const { client, upstream, finish } = await connect(t, {
    async render() { throw Error("private"); },
  });
  client.push({ type: "end" });
  upstream.push({ serverContent: { modelTurn: { parts: [part("ab")] }, turnComplete: true } });
  await tick();
  assert.deepEqual(client.sent.map(e => e.type), ["ready", "error"]);
  assert.doesNotMatch(JSON.stringify(client.sent), /private/);
  assert.equal(finish.mock.callCount(), 1);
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
  assert.equal(client.sent.length, 1);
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
