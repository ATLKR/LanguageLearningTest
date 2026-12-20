import test from "node:test";
import assert from "node:assert/strict";
import { launch, release } from "./runtime.js";

const runtimeSpec = { variant: "VARIANT_GPU", accelerator: "T4", shape: "SHAPE_STANDARD" };
const account = { name: "subscription", tier: "SUBSCRIPTION_TIER_PRO" };
const eligible = { runtimeSpecs: [{ key: runtimeSpec, eligible: true }] };
const op = "operations/test/op-001";
const gpu = "T4";
const name = "runtimes/camille-00000000-0000-4000-8000-000000000000";
const unavailable = () => Response.json({ error: { code: 503, status: "UNAVAILABLE" } }, { status: 503 });
const info = { url: "https://runtime.example/", token: "temporary", expireTime: "2099-01-01T00:00:00Z" };
const gone = () => Response.json({ error: { code: 404, status: "NOT_FOUND" } }, { status: 404 });

function scenario(t, responses) {
  const requests = [], receipts = [];
  let runtime;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { pathname, origin, searchParams } = new URL(url);
    assert.equal(origin, "https://colaboratory.googleapis.com");
    assert.equal(options.redirect, "manual");
    assert.equal(options.headers.Authorization, "Bearer example");
    requests.push(options.method + " " + pathname);
    if (options.method === "POST") {
      const requestId = searchParams.get("requestId");
      assert.equal(searchParams.get("runtimeId"), "camille-" + requestId);
      assert.deepEqual(JSON.parse(options.body), { runtimeSpec, version: "2026.07" });
      runtime = { name: "runtimes/camille-" + requestId, runtimeSpec, version: "2026.07", connectionInfo: info };
      assert.deepEqual(receipts.at(-1), { name: runtime.name, requestId, gpu, pending: true });
    }
    const next = responses.shift();
    assert.ok(next, "unexpected request");
    const data = typeof next === "function" ? next(runtime) : next;
    return data instanceof Response ? data : Response.json(data);
  });
  return {
    requests, receipts,
    async start() {
      return launch("example", undefined, r => receipts.push(r), () => {}, () => false);
    },
  };
}

test("polls one creation and verifies deletion by the matching runtime ID", async t => {
  const records = [];
  t.mock.method(console, "log", (...args) => records.push(args));
  const { start, receipts, requests } = scenario(t, [
    account, eligible, { name: op }, runtime => ({ name: op, done: true, response: runtime }),
    runtime => runtime, runtime => runtime, {}, gone,
  ]);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { assert.equal(ms, 1000); fn(); });
  assert.deepEqual(await start(), info);
  const { name, requestId } = receipts[0];
  assert.deepEqual(receipts, [{ name, requestId, gpu, pending: true }, { name, op, gpu }, { name, owned: true, gpu }]);
  await release("example", receipts[2]);
  assert.deepEqual(requests, [
    "GET /v1beta/subscription", "GET /v1beta/runtimespecs", "POST /v1beta/runtimes", "GET /v1/" + op,
    "GET /v1beta/" + name, "GET /v1beta/" + name, "DELETE /v1beta/" + name, "GET /v1beta/" + name,
  ]);
  assert.deepEqual(records.map(([r]) => r.stage),
    ["subscription", "specs", "create", "poll", "connect", "inspect", "delete", "verify"]);
  assert.equal(records.at(-1)[0].status, 404);
  assert.ok(records[3][0].elapsedMs >= 0);
  for (const [entry, ...extra] of records) {
    assert.equal(extra.length, 0);
    const { event, stage, ...measurements } = entry;
    assert.equal(event, "colab.http");
    assert.ok(Object.values(measurements).every(Number.isFinite));
    assert.ok(measurements.durationMs >= 0);
  }
});

test("a failed transport never logs the request, credentials or raw exception", async t => {
  const records = [];
  t.mock.method(Date, "now", () => 1);
  t.mock.method(console, "log", (...args) => records.push(args));
  t.mock.method(globalThis, "fetch", async () => { throw Error("private"); });
  await assert.rejects(() => release("example", { name, gpu, owned: true }), /요청 결과/);
  assert.deepEqual(records, [[{ event: "colab.http", stage: "inspect", status: 0, durationMs: 0 }]]);
});

test("rejects free accounts, ineligible GPU, access denial and ambiguous POST without fallback or retry", async t => {
  const { start, requests, receipts } = scenario(t, [
    { ...account, tier: "SUBSCRIPTION_TIER_FREE" }, eligible,
    account, { runtimeSpecs: [{ key: runtimeSpec, eligible: false }] },
    new Response("private error", { status: 403 }), eligible,
    account, eligible, new Response("invalid"),
  ]);
  await assert.rejects(start, /유료 구독/);
  await assert.rejects(start, /표준 GPU/);
  await assert.rejects(start, /HTTP 403/);
  await assert.rejects(start, /응답을 읽지/);
  assert.equal(requests.filter(s => s.startsWith("POST")).length, 1);
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].pending, true);
  await assert.rejects(() => release("example", receipts[0]), { message: /기록/ });
  assert.equal(requests.length, 9);
});

test("recovered receipts cannot release pending, failed or mismatched GPU assignments", async t => {
  const completed = { name: op, done: true, response: { name, runtimeSpec } };
  const { requests } = scenario(t, [
    { name: op }, { name: op, done: true, error: { code: 6 } },
    { ...completed, response: { name: "runtimes/other" } },
    completed, { name: "runtimes/other", version: "2026.07", runtimeSpec },
    completed, gone,
  ]);
  const recover = () => release("example", { name, op, gpu });
  await assert.rejects(() => release("example", { name }), /기록/);
  await assert.rejects(() => release("example", { name, gpu, op: "operations/../subscription" }), /작업/);
  await assert.rejects(recover, { message: /진행 중/, retryable: true });
  await recover();
  await assert.rejects(recover, /일치하지/);
  await assert.rejects(recover, /런타임 정보/);
  await recover();
  assert.equal(requests.filter(s => s.startsWith("DELETE")).length, 0);
});

test("an accepted delete without a verified absence is not success", async t => {
  const { start, requests, receipts } = scenario(t, [
    account, eligible, runtime => ({ name: op, done: true, response: runtime }),
    runtime => runtime, runtime => ({ name: op, done: true, response: runtime }),
    runtime => runtime, {}, runtime => runtime,
  ]);
  await start();
  await assert.rejects(() => release("example", receipts[1]), /확인하지/);
  assert.equal(requests.filter(s => s.startsWith("DELETE")).length, 1);
});

test("only structured denials and matching terminal failures clear a submitted intent", async t => {
  const fail = { name: op, done: true, error: { code: 9 } };
  const { start, receipts } = scenario(t, [
    account, eligible, Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } }, { status: 403 }),
    account, eligible, { name: op }, fail,
    account, eligible, { name: op }, { ...fail, name: op + "x" },
    account, eligible, unavailable,
  ]);
  t.mock.method(globalThis, "setTimeout", fn => fn());
  await assert.rejects(start, /HTTP 403/);
  assert.equal(receipts.at(-1), null);
  await assert.rejects(start, /코드 9/);
  assert.equal(receipts.at(-1), null);
  await assert.rejects(start, /생성 작업/);
  assert.equal(receipts.at(-1).op, op);
  await assert.rejects(start, /HTTP 503/);
  assert.equal(receipts.at(-1).pending, true);
});

test("only an UNAVAILABLE read before a delete may be retried", async t => {
  const ok = { name, runtimeSpec };
  const { requests } = scenario(t, [
    unavailable, new Response("", { status: 403 }), { name, runtimeSpec: { ...runtimeSpec, accelerator: "L4" } },
    { ...ok, version: "other" }, ok, unavailable, ok, {}, unavailable,
  ]);
  const recover = () => release("example", { name, gpu, owned: true });
  await assert.rejects(recover, { retryable: true });
  for (const match of [/HTTP 403/, /런타임 정보/, /런타임 정보/, /HTTP 503/, /HTTP 503/]) {
    await assert.rejects(recover, err => !err.retryable && match.test(err.message));
  }
  assert.equal(requests.filter(s => s.startsWith("DELETE")).length, 2);
});

test("require a confirmed version for use, allow omission on the verified runtime during cleanup", async t => {
  const unversioned = runtime => ({ ...runtime, version: undefined });
  const { start, receipts } = scenario(t, [
    account, eligible, runtime => ({ name: op, done: true, response: unversioned(runtime) }),
    unversioned, unversioned, {}, gone,
  ]);
  await assert.rejects(start, /버전/);
  await release("example", receipts.at(-1));
});

test("the allocation deadline includes the account checks and preserves the operation", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const { start, receipts, requests } = scenario(t, [
    () => { now += 14000; return account; }, eligible, { name: op }, ...Array(79).fill({ name: op }),
  ]);
  t.mock.method(globalThis, "setTimeout", (fn, ms) => { now += ms; fn(); });
  await assert.rejects(start, /초과/);
  assert.equal(receipts.at(-1).op, op);
  assert.ok(now < 150000 && requests.length < 80);
});
