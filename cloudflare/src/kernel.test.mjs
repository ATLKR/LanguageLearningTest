import assert from "node:assert/strict";
import { openRenderer } from "./kernel.js";

const info = { url: "https://gpu.example.test/", token: "synthetic-test-credential" };
const calls = [];
const pose = btoa("\0".repeat(523));
let fail = false, timing;
class Kernel extends EventTarget {
  accept() { this.readyState = 1; }
  close() { this.readyState = 3; }
  send(text) {
    const request = JSON.parse(text);
    const id = request.header.msg_id;
    const emit = (msg_type, content, msg_id = id) => this.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({
        parent_header: { msg_id }, header: { msg_type }, content,
      }) }),
    );
    calls.push(request);
    emit("error", {}, "different-request");
    if (request.metadata.lips) {
      emit("display_data", { data: { "application/json": { phase: "cuda" } } });
    }
    if (fail) return emit("error", { ename: "RuntimeError", evalue: info.token });
    const input = request.metadata.avatar;
    const frames = input && Array(Math.ceil(atob(input.pcm).length * 25 / (2 * input.rate))).fill(pose);
    emit("display_data", { data: { "application/json": input ? { frames } : { verified:true, timing } } });
    emit("status", { execution_state: "idle" });
    emit("execute_reply", { status: "ok" });
  }
}
globalThis.fetch = async (url, options) => {
  assert.equal(options.headers["X-Colab-Runtime-Proxy-Token"], info.token);
  assert.equal(options.redirect, "manual");
  assert.ok(!url.includes(info.token));
  if (options.method === "POST") {
    assert.equal(url, info.url + "api/kernels");
    return Response.json({ id: "test-1" }, { status: 201 });
  }
  assert.equal(options.headers.Upgrade, "websocket");
  assert.equal(new URL(url).pathname, "/api/kernels/test-1/channels");
  return { status: 101, webSocket: new Kernel() };
};
const renderer = await openRenderer(info, () => {});
assert.equal(renderer.alive(), true);
await renderer.ping();
assert.equal(calls[0].metadata.lips.length, 174);
assert.doesNotMatch(calls[0].content.code, /venv\.create|pip install/);
assert.equal((await renderer.render(btoa("ab".repeat(24000)), 24000, true)).length, 25);
assert.equal((await renderer.render(btoa("ab".repeat(8000)), 16000, false)).length, 13);
assert.equal(calls[2].metadata.avatar.reset, true);
assert.equal(calls[2].content.code, calls[3].content.code);
assert.ok(!calls[3].content.code.includes(calls[3].metadata.avatar.pcm));
await assert.rejects(renderer.render("print(1)", 16000));
await assert.rejects(renderer.render(btoa("ab".repeat(16001)), 16000));
assert.equal(calls.length, 4);
fail = true;
await assert.rejects(renderer.render("AAA=", 16000), e => !e.message.includes(info.token));
assert.equal(renderer.alive(), false);
await assert.rejects(renderer.ping());
renderer.close();
await assert.rejects(openRenderer(info, () => {}), error =>
  /Colab .*GPU.*RuntimeError/.test(error.message) && !error.message.includes(info.token));

fail = false;
let closedReason;
const liveRenderer = await openRenderer(info, () => {}, null, reason => { closedReason = reason; });
assert.equal(liveRenderer.alive(), true);
liveRenderer.close("kernel dropped");
assert.equal(liveRenderer.alive(), false);
assert.equal(closedReason, "kernel dropped");

fail = false;
const log = console.log, events = [];
try {
  console.log = value => events.push(value);
  (await openRenderer(info, () => {})).close();
  const metrics = { importsMs:23, cudaMs:7, waitMs:0, weightsMs:9, warmupMs:12, pythonMs:51, downloadMs:4 };
  timing = { ...metrics, event:"unexpected", extra:42, token:info.token };
  (await openRenderer(info, () => {})).close();
  timing = { waitMs:-1, weightsMs:1.5, cudaMs:90001, pythonMs:"51" };
  (await openRenderer(info, () => {})).close();
  assert.equal(events.length, 3);
  for (const [i, value] of events.entries()) {
    const { createMs, upgradeMs, setupMs, ...rest } = value;
    for (const ms of [createMs, upgradeMs, setupMs]) assert(Number.isSafeInteger(ms) && ms >= 0);
    assert.deepEqual(rest, { event:"kernel.boot", ...(i === 1 ? metrics : {}) });
  }
  console.log = () => { throw Error("logging unavailable"); };
  (await openRenderer(info, () => {})).close();
} finally {
  console.log = log;
}
