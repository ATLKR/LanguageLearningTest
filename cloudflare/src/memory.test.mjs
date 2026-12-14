import test from "node:test";
import assert from "node:assert/strict";
import { clearMemory, packMemory, readMemory, loadMemory, saveMemory } from "./memory.js";

test("memory keeps recent text turns, bounded and paired", () => {
  const long = "x".repeat(1000);
  const packed = packMemory([
    { role: "user", content: "Bonjour" },
    { role: "assistant", content: "Salut !" },
    { role: "user", content: "   " },
    { role: "system", content: "secret" },
    { role: "user", content: 42 },
    { role: "assistant", content: long },
  ]);
  assert.deepEqual(packed.map(m => m.role), ["user", "assistant", "assistant"]);
  assert.equal(packed.at(-1).content.length, 400);
  // A tutor-only tail (a greeting or an invitation) is still worth keeping.
  assert.equal(packed.length, 3);
});

test("memory keeps only the last twelve turns", () => {
  const history = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "turn " + i }));
  const packed = packMemory(history);
  assert.equal(packed.length, 12);
  assert.equal(packed[0].content, "turn 28");
  assert.equal(packed.at(-1).content, "turn 39");
});

test("a corrupt or hostile stored value never reaches the model", () => {
  assert.deepEqual(readMemory("not json"), []);
  assert.deepEqual(readMemory(""), []);
  assert.deepEqual(readMemory("null"), []);
  assert.deepEqual(readMemory(JSON.stringify([{ role: "user" }, { content: "hi" }])), []);
});

test("a missing, failing or absent KV store degrades to no memory", async () => {
  assert.deepEqual(await loadMemory({}, "learner"), []);
  assert.deepEqual(await loadMemory({ KV: { get: async () => { throw Error("private"); } } }, "learner"), []);
  await saveMemory({}, "learner", [{ role: "user", content: "hi" }]);
  const stored = [];
  const env = { KV: { put: async (key, value, options) => stored.push([key, value, options]) } };
  await saveMemory(env, "learner", []);
  assert.deepEqual(stored, []);
  await saveMemory(env, "learner", [{ role: "user", content: "Bonjour" }, { role: "assistant", content: "Salut" }]);
  assert.equal(stored[0][0], "memory:v2:learner");
  assert.equal(stored[0][2].expirationTtl, 14 * 24 * 60 * 60);
  assert.deepEqual(readMemory(stored[0][1]), [
    { role: "user", content: "Bonjour" }, { role: "assistant", content: "Salut" },
  ]);
});

// One deployment serves every account that can sign in: a single key would
// open a lesson with a stranger's sentences.
test("each learner reads and writes only their own key", async () => {
  const store = new Map();
  const env = { KV: {
    get: async key => store.get(key),
    put: async (key, value) => store.set(key, value),
  } };
  await saveMemory(env, "alice@example.test", [{ role: "user", content: "Je m'appelle Alice" }]);
  await saveMemory(env, "bob@example.test", [{ role: "user", content: "Je m'appelle Bob" }]);
  assert.deepEqual([...store.keys()].sort(), ["memory:v2:alice%40example.test", "memory:v2:bob%40example.test"]);
  assert.deepEqual((await loadMemory(env, "alice@example.test")).map(m => m.content), ["Je m'appelle Alice"]);
  assert.deepEqual((await loadMemory(env, "bob@example.test")).map(m => m.content), ["Je m'appelle Bob"]);
  assert.deepEqual(await loadMemory(env, "carol@example.test"), []);
});

test("no subject means no memory, not a shared one", async () => {
  const store = new Map([["memory:v1", JSON.stringify([{ role: "user", content: "old shared key" }])]]);
  const env = { KV: {
    get: async key => store.get(key),
    put: async (key, value) => store.set(key, value),
  } };
  for (const sub of ["", "   ", null, undefined, 42]) assert.deepEqual(await loadMemory(env, sub), []);
  await saveMemory(env, "", [{ role: "user", content: "Bonjour" }]);
  assert.deepEqual([...store.keys()], ["memory:v1"]);
});

// Asking for no record has to remove the copy an earlier call left behind.
test("clearing memory deletes only that learner's key and never throws", async () => {
  const store = new Map([
    ["memory:v2:alice%40example.test", JSON.stringify([{ role: "user", content: "Je m'appelle Alice" }])],
    ["memory:v2:bob%40example.test", JSON.stringify([{ role: "user", content: "Je m'appelle Bob" }])],
  ]);
  const env = { KV: { delete: async key => store.delete(key) } };
  await clearMemory(env, "alice@example.test");
  assert.deepEqual([...store.keys()], ["memory:v2:bob%40example.test"]);
  for (const sub of ["", "   ", null, undefined, 42]) await clearMemory(env, sub);
  assert.deepEqual([...store.keys()], ["memory:v2:bob%40example.test"]);
  await clearMemory({}, "alice@example.test");
  await clearMemory({ KV: { delete: async () => { throw Error("private"); } } }, "alice@example.test");
  await clearMemory(undefined, "alice@example.test");
});
