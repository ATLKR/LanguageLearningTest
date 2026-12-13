import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Keep runtime creation and release real. Stub the surrounding services.
const hooks = registerHooks({
  resolve(path, context, next) {
    const stub = {
      "./link.js": `export const readLink=(_,env)=>({token:"example",expires:Date.now()+3600000,refresh:env.refresh}),
        renewLink=(env,refresh)=>env.renew(refresh),
        seal=(_,data)=>JSON.stringify(data),unseal=(_,s)=>s==='expired'?null:JSON.parse(s)`,
      "./voice.js": `export const openVoice=(env,provider,emit,continuous)=>{
        if (continuous) env.emit=emit;
        emit({type:"ready",rate:24000});
        return {close(){}};
      }`,
      "./cache.js": "export const cacheAccess=env=>env.cache",
      "./kernel.js": "export const openRenderer=(connection,status,cache)=>cache.open()",
    }[path];
    if (!stub) return next(path, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
  },
});
const { Lesson } = await import("./lesson.js");
hooks.deregister();

const name = "runtimes/camille-00000000-0000-4000-8000-000000000000";
const op = "operations/example";
function scenario(t, receipt, replies) {
  let now = 1, alarm = now;
  const sealed = receipt && JSON.stringify({ token: "example", receipt: { name, gpu: "T4", ...receipt } });
  let lease = receipt === undefined ? undefined : { sealed: sealed || "expired", due: now, attempts: 0 };
  const storage = {
    transaction: fn => fn(storage),
    get: () => lease,
    put: (_, value) => { lease = value; },
    delete: () => { lease = undefined; },
    setAlarm: time => { alarm = time; },
    deleteAlarm: () => { alarm = undefined; },
  };
  const lesson = new Lesson({ storage }, {});
  const requests = [];
  t.mock.method(Date, "now", () => now);
  t.mock.method(globalThis, "fetch", async (url, options) => {
    requests.push(options.method);
    const reply = replies.shift();
    return typeof reply === "function" ? reply(new URL(url)) : reply;
  });
  return { lesson, requests, advance: () => { now += 60000; }, state: () => [lease?.due, lease?.attempts, alarm] };
}

for (const mode of ["stop during creation", "stop during setup", "setup failure", "render failure", "success", "renew", "denied"]) {
  test("GPU mode waits for Colab before starting voice: " + mode, async t => {
    const spec = { accelerator: "T4", variant: "VARIANT_GPU", shape: "SHAPE_STANDARD" };
    const pending = Promise.withResolvers();
    const started = Promise.withResolvers();
    const replies = [
      Response.json({ name: "subscription", tier: "SUBSCRIPTION_TIER_PRO" }),
      Response.json({ runtimeSpecs: [{ key: spec, eligible: true }] }),
      url => { started.resolve("runtimes/" + url.searchParams.get("runtimeId")); return pending.promise; },
    ];
    const { lesson, requests, state, advance } = scenario(t, undefined, replies);
    if (mode === "renew" || mode === "denied") {
      lesson.env.refresh = "fixture";
      lesson.env.renew = t.mock.fn(refresh => {
        if (mode === "denied") throw Error("private");
        return { token: "new", refresh, expires: Date.now()+3600000 };
      });
    }
    const sent = [], tasks = [];
    const client = Object.assign(new EventTarget(), {
      readyState: 1, accept() {}, close() { this.readyState = 3; },
      send(text) { sent.push(JSON.parse(text)); },
    });
    globalThis.WebSocketPair = class { constructor() { return [{}, client]; } };
    t.after(() => { delete globalThis.WebSocketPair; });
    t.after(() => client.dispatchEvent(new Event("close")));
    const json = Response.json.bind(Response);
    t.mock.method(globalThis, "Response", function () { return {}; });
    lesson.ctx.waitUntil = task => tasks.push(task);
    const stop = () => client.dispatchEvent(new MessageEvent("message", { data: '{"type":"stop"}' }));
    const close = t.mock.fn();
    lesson.env.cache = { open() {
      if (mode === "setup failure") throw Error("private");
      if (mode === "stop during setup") stop();
      return { idle: "face", loop: ["a"], close, async render() { throw Error("private"); } };
    }};
    await lesson.fetch(new Request("https://example.test/?gpu=1&continuous=1&provider=gemini", {
      headers: { "x-lesson-sub": "example" },
    }));
    const name = await started.promise;
    assert.equal(lesson.env.emit, undefined);
    assert.ok(!sent.some(event => event.type === "ready"));
    const speak = () => {
      lesson.env.emit({ type: "audio", data: "AP8=" });
      assert.equal(sent.at(-1).type, "audio");
      lesson.env.emit({ type: "end" });
    };
    const runtime = { name, runtimeSpec: spec, version: "2026.07", connectionInfo: {
      url: "https://example.test/", token: "example", expireTime: new Date(3600000).toISOString(),
    }};
    if (mode === "stop during creation") stop();
    else replies.push(json(runtime));
    replies.push(json(runtime), json({}), json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }));
    pending.resolve(json({ name: op, done: true, response: runtime }));
    await Promise.all(tasks);
    assert.ok(!sent.some(event => event.type === "avatar"));
    if (mode === "render failure" || mode === "success" || lesson.env.refresh) {
      assert.deepEqual(sent.at(-1), { type: "ready", rate: 24000, gpu: true });
      if (mode === "render failure") {
        speak();
        await new Promise(resolve => setImmediate(resolve));
      }
    } else {
      assert.equal(lesson.env.emit, undefined);
      assert.equal(client.readyState, 3);
      if (mode === "setup failure") {
        assert.equal(sent.at(-1).type, "error");
        assert.match(sent.at(-1).message, /GPU를 끄고/);
        assert.doesNotMatch(JSON.stringify(sent), /private/);
      }
    }
    if (mode === "render failure") {
      await Promise.all(tasks);
      assert.equal(lesson.busy, true);
      assert.equal(client.readyState, 1);
      assert.equal(requests.at(-2), "DELETE");
      assert.match(sent.at(-1).message, /음성으로/);
      assert.doesNotMatch(JSON.stringify(sent), /private/);
      speak();
    }
    if (mode === "success" || lesson.env.refresh) {
      for (let minute=0; minute<54; minute++) advance();
      await lesson.alarm();
      assert.equal(close.mock.callCount(), 0);
      advance();
      await Promise.all([lesson.alarm(), lesson.alarm()]);
      if (lesson.env.refresh) assert.equal(lesson.env.renew.mock.callCount(), 1);
      assert.equal(close.mock.callCount(), mode === "renew" ? 0 : 1);
      if (mode === "renew") {
        assert.equal(state()[0], 110*60000+1);
        assert.equal(JSON.parse(lesson.storage.get("lease").sealed).token, "new");
        assert.ok(!lesson.storage.get("lease").sealed.includes("fixture"));
      } else assert.equal(sent.at(-1).gpu, false);
      assert.equal(client.readyState, 1);
      if (mode !== "renew") speak();
    }
    stop();
    stop();
    await Promise.all(tasks);
    assert.equal(requests.filter(method => method === "DELETE").length, 1);
    assert.deepEqual(state(), [undefined, undefined, undefined]);
    assert.equal(lesson.busy, false);
    assert.equal(close.mock.callCount(), ["success", "renew", "denied", "render failure", "stop during setup"].includes(mode) ? 1 : 0);
  });
}

test("a pending creation gets three attempts, 60 seconds apart, without aborting a voice lesson", async t => {
  const { lesson, requests, advance, state } = scenario(t, { op }, Array.from({ length: 3 }, () => Response.json({ name: op })));
  lesson.busy = true;
  await lesson.alarm();
  assert.deepEqual(state(), [60001, 1, 60001]);
  await lesson.alarm();
  assert.equal(requests.length, 1);
  advance();
  await lesson.alarm();
  assert.deepEqual(state(), [120001, 2, 120001]);
  advance();
  await lesson.alarm();
  await lesson.alarm();
  assert.deepEqual(state(), [null, 3, undefined]);
  assert.deepEqual(requests, ["GET", "GET", "GET"]);
});

test("a confirmed failed creation frees the slot without deleting a runtime", async t => {
  const { lesson, requests, state } = scenario(t, { op }, [Response.json({ name: op, done: true, error: { code: 9 } })]);
  await lesson.alarm();
  assert.deepEqual(state(), [undefined, undefined, undefined]);
  assert.deepEqual(requests, ["GET"]);
});

for (const [label, receipt, replies, expected] of [
  ["expired", null, [], []],
  ["unknown creation", { pending: true }, [], []],
  ["denied", { op }, [new Response(null, { status: 403 })], ["GET"]],
  ["ambiguous delete", { owned: true }, [
    Response.json({ name, runtimeSpec: { accelerator: "T4", variant: "VARIANT_GPU", shape: "SHAPE_STANDARD" } }),
    Response.json({ error: { code: 503, status: "UNAVAILABLE" } }, { status: 503 }),
  ], ["GET", "DELETE"]],
]) {
  test(label + " blocks automatic replay", async t => {
    const { lesson, requests, state } = scenario(t, receipt, replies);
    await lesson.alarm();
    await lesson.alarm();
    assert.deepEqual(requests, expected);
    assert.deepEqual(state(), [null, 1, undefined]);
  });
}
