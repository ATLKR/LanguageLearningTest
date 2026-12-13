import test from "node:test";
import assert from "node:assert/strict";
import { talk } from "./talk.js";

async function connect(t, provider = "gemini") {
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
    provider, finish);
  t.after(cleanup);
  upstream.push(provider === "openai" ? { type: "session.started" } : { setupComplete: {} });
  client.push({ type: "start" });
  client.push(new ArrayBuffer(1280));
  return { client, upstream, finish, cleanup };
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const part = data => ({ inlineData: { data: btoa(data) } });

test("Gemini preserves PCM across chunks, captions and turn boundaries", async t => {
  const { client, upstream, finish } = await connect(t);
  assert.deepEqual(client.sent, [{ type: "ready", rate: 24000 }]);
  client.push({ type: "end" });
  const a = "a".repeat(1200), b = "b".repeat(96200);
  upstream.push({ serverContent: { modelTurn: { parts: [part(a), part(b)] } } });
  upstream.push({ serverContent: { outputTranscription: { text: "Bon !" }, turnComplete: true } });
  await tick();
  const packets = client.sent.filter(m => m.type === "audio");
  assert.equal(packets.map(p => atob(p.data)).join(""), a+b);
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
  const { client, upstream, finish } = await connect(t, "openai");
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

test("disconnect cancels all deadlines", async t => {
  const { upstream, cleanup, finish } = await connect(t);
  cleanup();
  t.mock.timers.tick(600000);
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
