import test from "node:test";
import assert from "node:assert/strict";
import { addVoiceSeconds, addWriting, loadUsage, remainingSeconds, seoulDate } from "./usage.js";

function kv() {
  const store = new Map();
  return { store, KV: {
    get: async key => store.get(key) ?? null,
    put: async (key, value) => store.set(key, value),
  } };
}

test("the budget day is Seoul's, and the cap defaults to thirty minutes", async () => {
  // 15:30 UTC is already the next day in Seoul.
  assert.equal(seoulDate(Date.UTC(2026, 11, 20, 15, 30)), "2026-12-21");
  const env = kv();
  const usage = await loadUsage(env, Date.UTC(2026, 11, 20, 3, 0));
  assert.deepEqual(usage, { date: "2026-12-20", voiceSeconds: 0, writing: 0,
    capSeconds: 1800, writingMax: 5 });
  assert.equal(remainingSeconds(usage), 1800);
});

test("voice seconds and writing counts accumulate under one day key", async () => {
  const env = { ...kv(), API_DAILY_MINUTES: "45", WRITING_DAILY_MAX: "3" };
  const noon = Date.UTC(2026, 11, 20, 3, 0);
  await addVoiceSeconds(env, 600.2, noon);
  await addVoiceSeconds(env, 60, noon);
  await addWriting(env, noon);
  const usage = await loadUsage(env, noon);
  assert.equal(usage.voiceSeconds, 661);
  assert.equal(usage.writing, 1);
  assert.equal(usage.capSeconds, 2700);
  assert.equal(remainingSeconds(usage), 2039);
  // A new Seoul day starts from zero without deleting the old counter.
  const tomorrow = await loadUsage(env, noon + 24 * 60 * 60 * 1000);
  assert.equal(tomorrow.voiceSeconds, 0);
});

test("a broken counter reads as zero instead of blocking the lesson", async () => {
  const env = { KV: { get: async () => "not json", put: async () => { throw Error(); } } };
  const usage = await loadUsage(env);
  assert.equal(usage.voiceSeconds, 0);
  await addVoiceSeconds(env, 10);
  await addWriting(env);
});
