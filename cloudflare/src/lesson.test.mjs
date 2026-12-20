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
        return { close(){},camera(){},interrupt(){},start(){},end(){} };
      }`,
      "./cache.js": "export const cacheAccess=env=>env.cache",
      "./kernel.js": "export const openRenderer=(connection,status,cache,onClose)=>cache.open(onClose)",
    }[path];
    if (!stub) return next(path, context);
    return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stub) };
  },
});
const { Lesson, idleExpired, voicedPacket } = await import("./lesson.js");
hooks.deregister();

// Colab bills a connected runtime by the minute, so an idle lesson must give it back.
test("an idle GPU lease expires on the configured minutes", () => {
  const limit = 15 * 60000
  assert.equal(idleExpired(0, limit - 1, 15), false)
  assert.equal(idleExpired(0, limit, 15), true)
  assert.equal(idleExpired(0, 60000, 1), true)
  // Unset or absurd values fall back to the 15 minute default.
  assert.equal(idleExpired(0, limit - 1, undefined), false)
  assert.equal(idleExpired(0, limit - 1, 0), false)
  assert.equal(idleExpired(0, limit * 2, undefined), true)
})

test("only real voice keeps an idle GPU lease alive", () => {
  assert.equal(voicedPacket(new ArrayBuffer(1280)), false)
  const quiet = new Int16Array(640).fill(120)
  assert.equal(voicedPacket(quiet.buffer), false)
  const voice = new Int16Array(640).fill(2400)
  assert.equal(voicedPacket(voice.buffer), true)
  assert.equal(idleExpired(0, 15 * 60000, 15), true)
})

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

test("diagnostics expose 24 recent lifecycle events without opening a lesson or revealing its receipt", async t => {
  const { lesson, requests } = scenario(t, { owned: true }, []);
  const kv = new Map();
  lesson.storage.kv = { get: k => kv.get(k), put: (k, v) => kv.set(k, v) };
  lesson.storage.getAlarm = () => 60;
  t.mock.method(console, "log", () => {});
  for (let i = 0; i < 26; i++) lesson.log("lesson.start", { gpu:true });
  lesson.log("lesson.detach", { stage:"gpu" });
  const url = "https://example.test/api/diagnostics";
  assert.equal((await lesson.fetch(new Request(url))).status, 403);
  const headers = { "x-lesson-sub":"owner" };
  assert.equal((await lesson.fetch(new Request(url, { headers, method:"POST" }))).status, 403);
  const response = await lesson.fetch(new Request(url, { headers }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    busy:false, phase:null, returnBy:null, hasLease:true, alarm:60,
    recent:[{at:1, event:"lesson.detach"}, ...Array(23).fill({at:1, event:"lesson.start"})],
  });
  assert.deepEqual(requests, []);
});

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

for (const mode of ["resume", "detached ready", "renew detached", "expiry", "restart", "owner stop",
  "reply length cut", "undelivered voice start", "legacy"]) {
  test("GPU phone transport: " + mode, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const spec = { accelerator: "T4", variant: "VARIANT_GPU", shape: "SHAPE_STANDARD" };
    const pending = Promise.withResolvers(), started = Promise.withResolvers();
    const json = Response.json.bind(Response);
    const replies = [
      json({ name: "subscription", tier: "SUBSCRIPTION_TIER_PRO" }),
      json({ runtimeSpecs: [{ key: spec, eligible: true }] }),
      url => { started.resolve("runtimes/" + url.searchParams.get("runtimeId")); return pending.promise; },
    ];
    const { lesson, requests, state, advance } = scenario(t, undefined, replies);
    const tasks = [];
    lesson.ctx.waitUntil = task => tasks.push(task);
    const render = t.mock.fn(async () => []);
    lesson.env.cache = { open: () => ({ render }) };
    if (mode === "renew detached") {
      lesson.env.refresh = "fixture";
      lesson.env.renew = () => ({ token: "renewed", expires: Date.now() + 3600000 });
    }
    globalThis.WebSocketPair = class {
      constructor() {
        const socket = Object.assign(new EventTarget(), {
          readyState: 1, sent: [], accept() {}, close() { this.readyState = 3; },
          send(value) { this.sent.push(JSON.parse(value)); },
          push(type) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type }) })); },
        });
        return [socket, socket];
      }
    };
    t.after(() => { delete globalThis.WebSocketPair; });
    t.mock.method(globalThis, "Response", function (_, init) { return init; });
    const room = crypto.randomUUID();
    const query = "?gpu=1&continuous=1&provider=gemini" + (mode === "legacy" ? "" : "&room=" + room);
    const resume = query + "&resume=1";
    const fetch = (path, sub = "owner", method = "GET") => lesson.fetch(
      new Request("https://example.test/api/live" + path, { method, headers: { "x-lesson-sub": sub } }));
    const stop = sub => fetch("/stop?room=" + room, sub, "POST");
    assert.equal((await fetch(resume)).status, 410);
    const first = (await fetch(query)).webSocket;
    const name = await started.promise;
    const runtime = { name, runtimeSpec: spec, version: "2026.07", connectionInfo: {
      url: "https://example.test/", token: "example", expireTime: new Date(3600000).toISOString(),
    }};
    if (mode !== "legacy") first.push("detach");
    first.dispatchEvent(new Event("close"));
    if (mode !== "legacy") replies.push(json(runtime));
    replies.push(json(runtime), json({}), json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }));
    let second;
    if (mode === "resume") {
      assert.equal((await fetch(query)).status, 409);
      assert.equal((await fetch(resume, "other")).status, 410);
      assert.equal((await fetch(resume.replace(room, crypto.randomUUID()))).status, 410);
      assert.equal((await fetch(resume.replace("gemini", "openai"))).status, 410);
      assert.equal((await fetch(resume.replace("continuous=1", "continuous=0"))).status, 410);
      second = (await fetch(resume)).webSocket;
      assert.deepEqual(second.sent.at(-1), first.sent.at(-1));
      first.push("stop");
    } else if (mode === "undelivered voice start") {
      const phone = (await fetch(resume)).webSocket;
      const send = phone.send.bind(phone);
      phone.send = value => {
        if (lesson.session.phase() === "voice" && JSON.parse(value).type === "status") throw Error("offline");
        send(value);
      };
    }
    pending.resolve(json({ name: op, done: true, response: runtime }));
    await Promise.all(tasks);
    if (mode !== "legacy" && !second) {
      assert.equal(lesson.env.emit, undefined);
      assert.equal(state()[2], 10 * 60000 + 1);
      assert.equal(requests.includes("DELETE"), false);
    }
    if (mode === "resume" || mode === "detached ready" || mode === "renew detached" || mode === "undelivered voice start") {
      second ??= (await fetch(resume)).webSocket;
      await Promise.all(tasks);
      const ready = { type: "ready", rate: 24000, gpu: true };
      assert.deepEqual(second.sent.at(-1), ready);
      assert.equal(second.sent.filter(event => event.type === "ready").length, 1);
      assert.equal(state()[2], 55 * 60000 + 1);
      const emit = lesson.env.emit;
      second.push("start");
      if (mode === "renew detached") for (let i = 0; i < 54; i++) advance();
      second.dispatchEvent(new Event("error"));
      if (mode === "renew detached") {
        await Promise.all(tasks);
        assert.equal(state()[2], 55 * 60000 + 1);
        advance();
        await lesson.alarm();
        assert.equal(state()[2], 64 * 60000 + 1);
      }
      emit({ type: "audio", data: btoa("a".repeat(7680)) });
      assert.equal(render.mock.callCount(), 0);
      const third = (await fetch(resume)).webSocket;
      assert.deepEqual(third.sent, [ready]);
      await Promise.all(tasks);
      if (mode === "renew detached") assert.equal(state()[2], 110 * 60000 + 1);
      const fourth = (await fetch(resume)).webSocket;
      third.dispatchEvent(new Event("close"));
      third.push("stop");
      fourth.push("start");
      assert.equal(lesson.env.emit, emit);
      emit({ type: "audio", data: "AP8=" });
      assert.equal(fourth.sent.at(-1).type, "audio");
      fourth.push("stop");
    } else if (mode === "reply length cut") {
      const phone = (await fetch(resume)).webSocket;
      await Promise.all(tasks);
      const emit = lesson.env.emit;
      phone.push("start");
      emit({ type: "audio", data: btoa("a".repeat(30 * 24000 * 2)) });
      assert.equal(phone.sent.at(-1).type, "audio");
      emit({ type: "audio", data: "AP8=" }); // One sample over the cap.
      // A phone that can still hear gets the story cut, not the lesson ended.
      assert.equal((await fetch(resume)).status, 101);
      assert.equal(lesson.env.emit, emit);
      assert.equal(phone.sent.at(-1).type, "interrupt");
      assert.ok(phone.sent.some(message => message.type === "status" && /30초/.test(message.message)));
    } else if (mode === "owner stop") {
      assert.equal((await stop("other")).status, 410);
      assert.equal((await stop("owner")).status, 204);
    } else if (mode === "expiry" || mode === "restart") {
      const active = mode === "restart" ? new Lesson(lesson.ctx, lesson.env) : lesson;
      for (let i = 0; i < 9; i++) advance();
      await active.alarm();
      assert.equal(requests.includes("DELETE"), false);
      advance();
      await active.alarm();
      await active.alarm();
    }
    await Promise.all(tasks);
    // The cut phone kept its lesson, so there is nothing left to tear down.
    if (mode === "reply length cut") return;
    assert.equal((await fetch(resume)).status, 410);
    if (["resume", "detached ready", "renew detached", "undelivered voice start"].includes(mode)) {
      // A clean stop keeps a healthy GPU warm until GPU_IDLE_MINUTES expires.
      assert.equal(requests.filter(v => v === "DELETE").length, 0);
      assert.equal(state()[2], Date.now() + 15 * 60000);
      for (let i = 0; i < 14; i++) advance();
      await lesson.alarm();
      assert.equal(requests.filter(v => v === "DELETE").length, 0);
      advance();
      await lesson.alarm();
      await Promise.all(tasks);
    }
    assert.deepEqual(state(), [undefined, undefined, undefined]);
    assert.equal(requests.filter(v => v === "POST").length, 1);
    assert.equal(requests.filter(v => v === "DELETE").length, 1);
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

// The voice session carries the signed-in subject, so Camille can only recall
// the learner who is speaking now.
// Memory is opt-in: the learner's record switch rides on the socket as memory=1.
async function audioLesson(t, query) {
  const { lesson } = scenario(t, undefined, []);
  const tasks = [];
  lesson.ctx.waitUntil = task => tasks.push(task);
  const read = [], cleared = [];
  lesson.env.KV = {
    get: async key => { read.push(key); },
    put: async () => {},
    delete: async key => { cleared.push(key); },
  };
  globalThis.WebSocketPair = class {
    constructor() {
      const socket = Object.assign(new EventTarget(), {
        readyState: 1, accept() {}, close() { this.readyState = 3; },
        send() {}, push() {},
      });
      return [socket, socket];
    }
  };
  t.after(() => { delete globalThis.WebSocketPair; });
  t.mock.method(globalThis, "Response", function (_, init) { return init; });
  const response = await lesson.fetch(new Request(
    "https://example.test/api/live?continuous=1&provider=gemini" + query,
    { headers: { "x-lesson-sub": "alice@example.test" } }));
  const client = response.webSocket;
  t.after(() => client?.dispatchEvent(new Event("close")));
  await Promise.all(tasks);
  await new Promise(resolve => setImmediate(resolve));
  return { read, cleared };
}

test("an audio lesson reads memory for the signed-in subject when asked to", async t => {
  const { read, cleared } = await audioLesson(t, "&memory=1");
  // The budget counter is separate from conversation memory and always read.
  assert.deepEqual(read.filter(key => key.startsWith("memory:")), ["memory:v2:alice%40example.test"]);
  assert.deepEqual(cleared, []);
});

// No switch, no copy: the default lesson neither reads nor leaves one behind.
test("a lesson without the record switch reads nothing and clears the copy", async t => {
  const { read, cleared } = await audioLesson(t, "");
  assert.deepEqual(read.filter(key => key.startsWith("memory:")), []);
  assert.deepEqual(cleared, ["memory:v2:alice%40example.test"]);
});

// Shared harness for pre-warm, warm reuse, expiry, release and fallback tests.
function warmHarness(t, { open, env = {} } = {}) {
  const spec = { accelerator: "T4", variant: "VARIANT_GPU", shape: "SHAPE_STANDARD" };
  const json = Response.json.bind(Response);
  const replies = [];
  const { lesson, requests, advance, state } = scenario(t, undefined, replies);
  Object.assign(lesson.env, env);
  const tasks = [];
  lesson.ctx.waitUntil = task => tasks.push(task);
  let openCount = 0;
  lesson.env.cache = {
    open(onClose) {
      openCount++;
      return open ? open(openCount, onClose) : {
        alive: () => true,
        ping: async () => {},
        close: t.mock.fn(),
        render: t.mock.fn(async () => [btoa("f")]),
      };
    },
  };
  const queueBoot = (pending) => {
    let createdName;
    replies.push(
      json({ name: "subscription", tier: "SUBSCRIPTION_TIER_PRO" }),
      json({ runtimeSpecs: [{ key: spec, eligible: true }] }),
      url => {
        createdName = "runtimes/" + url.searchParams.get("runtimeId");
        const runtime = {
          name: createdName, runtimeSpec: spec, version: "2026.07",
          connectionInfo: { url: "https://example.test/", token: "example", expireTime: new Date(Date.now() + 3600000).toISOString() },
        };
        if (pending) {
          pending.resolveName(createdName, runtime);
          return pending.promise;
        }
        return json({ name: op, done: true, response: runtime });
      },
      () => json({
        name: createdName, runtimeSpec: spec, version: "2026.07",
        connectionInfo: { url: "https://example.test/", token: "example", expireTime: new Date(Date.now() + 3600000).toISOString() },
      }),
    );
  };
  const queueRelease = () => {
    replies.push(
      url => json({ name: url.pathname.replace("/v1beta/", ""), runtimeSpec: spec, version: "2026.07" }),
      json({}),
      json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 }),
    );
  };
  globalThis.WebSocketPair = class {
    constructor() {
      const socket = Object.assign(new EventTarget(), {
        readyState: 1, sent: [], accept() {}, close() { this.readyState = 3; },
        send(value) { this.sent.push(JSON.parse(value)); },
        push(type) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type }) })); },
      });
      return [socket, socket];
    }
  };
  t.after(() => { delete globalThis.WebSocketPair; });
  const RealResponse = Response;
  t.mock.method(globalThis, "Response", function (body, init) {
    if (init?.status === 101) return init;
    return new RealResponse(body, init);
  });
  const call = (path, method = "GET", sub = "owner") => lesson.fetch(
    new Request("https://example.test" + path, { method, headers: sub ? { "x-lesson-sub": sub } : {} })
  );
  const drain = async () => {
    while (tasks.length) {
      const batch = tasks.splice(0);
      await Promise.all(batch);
    }
  };
  return {
    lesson, requests, advance, state, call, drain, queueBoot, queueRelease,
    get openCount() { return openCount; },
  };
}

test("pre-warm prepares GPU in background, reports status, is idempotent, and lesson reuses it immediately", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = warmHarness(t);
  assert.equal((await h.call("/api/gpu/status", "GET", null)).status, 403);
  assert.deepEqual(await (await h.call("/api/gpu/status")).json(), {
    state: "idle", phase: null, message: "", warmUntil: null, busy: false,
  });

  const pending = Promise.withResolvers();
  let createdRuntime;
  const gate = { promise: pending.promise, resolveName: (_, rt) => { createdRuntime = rt; } };
  h.queueBoot(gate);

  const warmRes = await h.call("/api/gpu/warm", "POST");
  assert.equal(warmRes.status, 200);
  const warming = await warmRes.json();
  assert.equal(warming.state, "warming");
  assert.equal(warming.warmUntil, 10 * 60000 + 1);

  // Duplicate warm call is idempotent and does not allocate a second runtime.
  const secondWarm = await (await h.call("/api/gpu/warm", "POST")).json();
  assert.equal(secondWarm.state, "warming");

  // Resolve Colab allocation and finish kernel setup.
  await new Promise(resolve => setImmediate(resolve));
  pending.resolve(Response.json({ name: op, done: true, response: createdRuntime }));
  await h.drain();

  const ready = await (await h.call("/api/gpu/status")).json();
  assert.equal(ready.state, "ready");
  assert.equal(ready.warmUntil, 10 * 60000 + 1);
  assert.equal(h.requests.filter(m => m === "POST").length, 1);
  assert.equal(h.openCount, 1);
  assert.equal(h.lesson.env.emit, undefined);

  // Starting a lesson immediately reuses the warm renderer without a new allocation.
  const room = crypto.randomUUID();
  const phone = (await h.call("/api/live?gpu=1&continuous=1&provider=gemini&room=" + room)).webSocket;
  await h.drain();
  assert.deepEqual(phone.sent.at(-1), { type: "ready", rate: 24000, gpu: true });
  assert.equal(h.requests.filter(m => m === "POST").length, 1);
  assert.equal(h.openCount, 1);
  assert.equal(h.state()[2], 55 * 60000 + 1);

  // Explicit release refuses while a lesson is active.
  assert.equal((await h.call("/api/gpu/release", "POST")).status, 409);

  // Ending the lesson cleanly keeps the GPU warm, and a second lesson reuses it again.
  phone.push("stop");
  await h.drain();
  assert.equal(h.lesson.busy, false);
  assert.equal(h.requests.filter(m => m === "DELETE").length, 0);
  assert.equal((await (await h.call("/api/gpu/status")).json()).state, "ready");

  const phone2 = (await h.call("/api/live?gpu=1&continuous=1&provider=openai&room=" + crypto.randomUUID())).webSocket;
  await h.drain();
  assert.deepEqual(phone2.sent.at(-1), { type: "ready", rate: 24000, gpu: true });
  assert.equal(h.requests.filter(m => m === "POST").length, 1);
  assert.equal(h.openCount, 1);

  h.queueRelease();
  phone2.push("stop");
  await h.drain();
  assert.equal((await h.call("/api/gpu/release", "POST")).status, 204);
  await h.drain();
  assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
  assert.deepEqual(h.state(), [undefined, undefined, undefined]);
  assert.equal((await (await h.call("/api/gpu/status")).json()).state, "idle");
});

test("lesson starting during an in-flight pre-warm joins it without allocating twice", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = warmHarness(t);
  const pending = Promise.withResolvers();
  let createdRuntime;
  h.queueBoot({ promise: pending.promise, resolveName: (_, rt) => { createdRuntime = rt; } });

  await h.call("/api/gpu/warm", "POST");
  await new Promise(resolve => setImmediate(resolve));

  const phone = (await h.call("/api/live?gpu=1&continuous=1&provider=gemini&room=" + crypto.randomUUID())).webSocket;
  assert.equal(h.lesson.env.emit, undefined);

  pending.resolve(Response.json({ name: op, done: true, response: createdRuntime }));
  await h.drain();

  assert.deepEqual(phone.sent.at(-1), { type: "ready", rate: 24000, gpu: true });
  assert.equal(h.requests.filter(m => m === "POST").length, 1);
  assert.equal(h.openCount, 1);

  h.queueRelease();
  phone.push("stop");
  await h.drain();
  await h.call("/api/gpu/release", "POST");
  await h.drain();
  assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
});

for (const restart of [false, true]) {
  test("pre-warmed GPU returns automatically after 10 minutes without renewing token" + (restart ? " (after DO restart)" : ""), async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const renew = t.mock.fn(() => ({ token: "new", expires: Date.now() + 3600000 }));
    const h = warmHarness(t, { env: { refresh: "fixture", renew } });
    h.queueBoot();
    await h.call("/api/gpu/warm", "POST");
    await h.drain();
    assert.equal((await (await h.call("/api/gpu/status")).json()).state, "ready");
    assert.equal(h.state()[2], 10 * 60000 + 1);

    const target = restart ? new Lesson(h.lesson.ctx, h.lesson.env) : h.lesson;
    h.queueRelease();
    for (let i = 0; i < 9; i++) h.advance();
    await target.alarm();
    assert.equal(h.requests.filter(m => m === "DELETE").length, 0);

    h.advance();
    await target.alarm();
    await h.drain();
    assert.equal(renew.mock.callCount(), 0);
    assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
    assert.deepEqual(h.state(), [undefined, undefined, undefined]);
    assert.equal((await (await target.fetch(new Request("https://example.test/api/gpu/status", {
      headers: { "x-lesson-sub": "owner" },
    }))).json()).state, "idle");
  });
}

test("post-lesson warm retention honors configured GPU_IDLE_MINUTES", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = warmHarness(t, { env: { GPU_IDLE_MINUTES: "5" } });
  h.queueBoot();
  const phone = (await h.call("/api/live?gpu=1&continuous=1&provider=gemini&room=" + crypto.randomUUID())).webSocket;
  await h.drain();
  phone.push("stop");
  await h.drain();
  assert.equal(h.state()[2], 5 * 60000 + 1);

  h.queueRelease();
  for (let i = 0; i < 4; i++) h.advance();
  await h.lesson.alarm();
  assert.equal(h.requests.filter(m => m === "DELETE").length, 0);
  h.advance();
  await h.lesson.alarm();
  await h.drain();
  assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
  assert.deepEqual(h.state(), [undefined, undefined, undefined]);
});

for (const failure of ["alive false", "ping fails", "kernel close", "evicted isolate"]) {
  test("dead warm renderer falls back to a fresh GPU allocation: " + failure, async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let alive = true, pingFails = false, closeHandler;
    const h = warmHarness(t, {
      open(count, onClose) {
        if (count === 1) closeHandler = onClose;
        return {
          alive: () => (count === 1 ? alive : true),
          ping: async () => { if (count === 1 && pingFails) throw Error("kernel restarted"); },
          close: t.mock.fn(),
          render: t.mock.fn(async () => [btoa("f")]),
        };
      },
    });
    h.queueBoot();
    await h.call("/api/gpu/warm", "POST");
    await h.drain();
    assert.equal(h.openCount, 1);
    assert.equal(h.requests.filter(m => m === "POST").length, 1);

    h.queueRelease();
    h.queueBoot();
    let target = h.lesson;
    if (failure === "alive false") alive = false;
    else if (failure === "ping fails") pingFails = true;
    else if (failure === "kernel close") {
      closeHandler?.("Colab 연결 종료 (1006)");
      await h.drain();
      assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
    } else if (failure === "evicted isolate") {
      target = new Lesson(h.lesson.ctx, h.lesson.env);
    }

    const phone = (await target.fetch(new Request(
      "https://example.test/api/live?gpu=1&continuous=1&provider=gemini&room=" + crypto.randomUUID(),
      { headers: { "x-lesson-sub": "owner" } },
    ))).webSocket;
    await h.drain();
    assert.deepEqual(phone.sent.at(-1), { type: "ready", rate: 24000, gpu: true });
    assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
    assert.equal(h.requests.filter(m => m === "POST").length, 2);
    assert.equal(h.openCount, 2);

    h.queueRelease();
    phone.push("stop");
    await h.drain();
    await target.fetch(new Request("https://example.test/api/gpu/release", {
      method: "POST", headers: { "x-lesson-sub": "owner" },
    }));
    await h.drain();
    assert.equal(h.requests.filter(m => m === "DELETE").length, 2);
  });
}

test("starting a non-GPU lesson releases an idle warm GPU", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = warmHarness(t);
  h.queueBoot();
  await h.call("/api/gpu/warm", "POST");
  await h.drain();
  assert.equal((await (await h.call("/api/gpu/status")).json()).state, "ready");

  h.queueRelease();
  const phone = (await h.call("/api/live?gpu=0&continuous=1&provider=gemini")).webSocket;
  await h.drain();
  assert.equal(h.requests.filter(m => m === "DELETE").length, 1);
  assert.deepEqual(h.state(), [undefined, undefined, undefined]);
  phone.push("stop");
  await h.drain();
});

test("Lesson DO gates POST /api/live/webrtc by active session, owner sub, token, daily cap, and supports WS fallback", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"] });
  const kvStore = new Map();
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(Date.now()));
  kvStore.set("usage:v1:" + today, JSON.stringify({ voiceSeconds: 1740, writing: 0 })); // 60s left

  const storage = {
    kv: { get: () => [], put: () => {} },
    transaction: fn => fn(storage),
    get: async () => undefined,
    put: async () => {},
    delete: async () => {},
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    getAlarm: async () => null,
  };
  const tasks = [];
  const env = {
    OPENAI_API_KEY: "sk-owner-secret",
    KV: {
      get: async k => kvStore.get(k) ?? null,
      put: async (k, v) => kvStore.set(k, v),
      delete: async k => kvStore.delete(k),
    },
  };
  const lesson = new Lesson({ storage, waitUntil: p => tasks.push(p) }, env);
  const drain = async () => { while (tasks.length) await tasks.shift(); };
  const upstreamCalls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    upstreamCalls.push({ url, method: init.method, auth: init.headers?.Authorization });
    if (init.method === "POST") {
      return Response.json({
        session: { id: "live_do_1" },
        transport: { type: "webrtc", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" },
      }, { status: 201 });
    }
    return new Response(null, { status: 204 });
  });
  globalThis.WebSocketPair = class {
    constructor() {
      const socket = Object.assign(new EventTarget(), {
        readyState: 1, sent: [], accept() {}, close() { this.readyState = 3; },
        send(value) { this.sent.push(JSON.parse(value)); },
        push(obj) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(obj) })); },
      });
      return [socket, socket];
    }
  };
  t.after(() => { delete globalThis.WebSocketPair; });
  const RealResponse = Response;
  t.mock.method(globalThis, "Response", function (body, init) {
    if (init?.status === 101) return init;
    return new RealResponse(body, init);
  });

  const postSdp = (body, sub = "owner") => lesson.fetch(new Request("https://example.test/api/live/webrtc", {
    method: "POST",
    headers: { "x-lesson-sub": sub, "content-type": "application/json" },
    body: JSON.stringify(body),
  }));

  // No active session -> 409.
  assert.equal((await postSdp({ sdp: "v=0\r\n", token: "any" })).status, 409);

  // Open WebRTC control socket.
  const phone = (await lesson.fetch(new Request(
    "https://example.test/api/live?gpu=0&continuous=1&provider=openai&transport=webrtc&level=b1",
    { headers: { "x-lesson-sub": "owner" } },
  ))).webSocket;
  await drain();
  const initMsg = phone.sent.find(e => e.type === "webrtc_init");
  assert.ok(initMsg?.token);
  assert.equal(initMsg.remainingSeconds, 60);

  // Wrong owner or wrong token is refused before reaching OpenAI.
  assert.equal((await postSdp({ sdp: "v=0\r\n", token: initMsg.token }, "other")).status, 403);
  assert.equal((await postSdp({ sdp: "v=0\r\n", token: "wrong-token" }, "owner")).status, 403);
  assert.equal(upstreamCalls.length, 0);

  // Valid owner + token relays SDP to OpenAI and never leaks the API key.
  const ok = await postSdp({ sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n", token: initMsg.token }, "owner");
  assert.equal(ok.status, 200);
  const answerText = await ok.text();
  assert.doesNotMatch(answerText, /sk-owner-secret/);
  const answer = JSON.parse(answerText);
  assert.equal(answer.sessionId, "live_do_1");
  assert.equal(answer.remainingSeconds, 60);
  assert.equal(upstreamCalls[0].auth, "Bearer sk-owner-secret");

  // Mid-session daily cap expiry ends the lesson, emits daily_cap, and calls DELETE server-side.
  t.mock.timers.tick(60000);
  await drain();
  assert.equal(phone.sent.at(-1).type, "error");
  assert.equal(phone.sent.at(-1).code, "daily_cap");
  assert.equal(upstreamCalls.at(-1).method, "DELETE");
  assert.match(upstreamCalls.at(-1).url, /\/live_do_1$/);
  assert.equal(lesson.busy, false);

  // Reset budget and verify pre-start fallback_ws switches cleanly to WS voice on the same socket.
  kvStore.set("usage:v1:" + today, JSON.stringify({ voiceSeconds: 0, writing: 0 }));
  const phone2 = (await lesson.fetch(new Request(
    "https://example.test/api/live?gpu=0&continuous=1&provider=openai&transport=webrtc",
    { headers: { "x-lesson-sub": "owner" } },
  ))).webSocket;
  await drain();
  assert.ok(phone2.sent.some(e => e.type === "webrtc_init"));
  phone2.push({ type: "fallback_ws" });
  await drain();
  assert.ok(phone2.sent.some(e => e.type === "ready"));
  phone2.push({ type: "stop" });
  await drain();
  assert.equal(lesson.busy, false);
});
