import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Isolate the alarm and the real runtime release logic from login, audio and credentials.
const hooks = registerHooks({
  resolve(path, context, next) {
    if (path !== "./link.js" && path !== "./talk.js") return next(path, context);
    const stub = "export const talk=null,readLink=null,seal=null,unseal=(_,s)=>s==='expired'?null:JSON.parse(s)";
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
  let lease = { sealed: sealed || "expired", due: now, attempts: 0 };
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
  t.mock.method(globalThis, "fetch", async (_, options) => {
    requests.push(options.method);
    return replies.shift();
  });
  return { lesson, requests, advance: () => { now += 60000; }, state: () => [lease?.due, lease?.attempts, alarm] };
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
