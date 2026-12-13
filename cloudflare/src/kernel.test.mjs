import assert from "node:assert/strict";
import { openRenderer } from "./kernel.js";

const info = { url: "https://gpu.example.test/", token: "synthetic-test-credential" };
const calls = [];
const jpeg = "/9j/2Q==";
let fail = false;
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
    if (request.content.code.includes("venv.create")) {
      emit("display_data", { data: { "application/json": { phase: "venv" } } });
    }
    if (fail) return emit("error", { ename: "RuntimeError", evalue: info.token });
    const input = request.metadata.avatar;
    const frames = input && Array(Math.ceil(atob(input.pcm).length * 15 / (2 * input.rate))).fill(jpeg);
    emit("display_data", { data: { "application/json": input ? { frames } : { idle: jpeg } } });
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
// FunASR's trainer imports oss2 even when only its encoder is used.
assert.ok(calls[0].content.code.includes('"oss2==2.19.1"'), "Missing LiteAvatar import dependency");
assert.ok(calls[0].content.code.includes('"--python", python'));
assert.equal(renderer.idle, jpeg);
assert.equal((await renderer.render(btoa("ab".repeat(24000)), 24000)).length, 15);
assert.equal((await renderer.render(btoa("ab".repeat(8000)), 16000)).length, 8);
assert.equal(calls[2].content.code, calls[3].content.code);
assert.ok(!calls[2].content.code.includes(calls[2].metadata.avatar.pcm));
await assert.rejects(renderer.render("print(1)", 16000));
await assert.rejects(renderer.render(btoa("ab".repeat(16001)), 16000));
assert.equal(calls.length, 4);
fail = true;
await assert.rejects(renderer.render("AAA=", 16000), e => !e.message.includes(info.token));
renderer.close();
await assert.rejects(openRenderer(info, () => {}), error =>
  /Colab .*Python.*RuntimeError/.test(error.message) && !error.message.includes(info.token));
