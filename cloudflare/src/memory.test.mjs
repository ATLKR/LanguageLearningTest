import test from "node:test";
import assert from "node:assert/strict";
import { packMemory, readMemory, loadMemory, saveMemory } from "./memory.js";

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
  assert.deepEqual(await loadMemory({}), []);
  assert.deepEqual(await loadMemory({ KV: { get: async () => { throw Error("private"); } } }), []);
  await saveMemory({}, [{ role: "user", content: "hi" }]);
  const stored = [];
  const env = { KV: { put: async (key, value, options) => stored.push([key, value, options]) } };
  await saveMemory(env, []);
  assert.deepEqual(stored, []);
  await saveMemory(env, [{ role: "user", content: "Bonjour" }, { role: "assistant", content: "Salut" }]);
  assert.equal(stored[0][0], "memory:v1");
  assert.equal(stored[0][2].expirationTtl, 14 * 24 * 60 * 60);
  assert.deepEqual(readMemory(stored[0][1]), [
    { role: "user", content: "Bonjour" }, { role: "assistant", content: "Salut" },
  ]);
});
