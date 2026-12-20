import test from "node:test";
import assert from "node:assert/strict";
import { correctWriting, countWords, validateWriting, WritingError } from "./writing.js";

const TEXT = "Hier je suis allé au travail avec le bus et je suis fatigué.";

test("writing input is bounded before any paid call", () => {
  assert.deepEqual(validateWriting({ text: "  " + TEXT + "  ", topic: " travail ", level: "b1" }),
    { text: TEXT, topic: "travail", level: "b1" });
  // An unknown level falls back instead of failing the learner's text.
  assert.equal(validateWriting({ text: TEXT, level: "c2" }).level, "a1");
  for (const [input, code] of [
    [null, "invalid_body"],
    [{ text: "Bonjour." }, "text_too_short"],
    [{ text: "mot ".repeat(900) }, "text_too_long"],
    [{ text: 42 }, "text_too_short"],
  ]) {
    assert.throws(() => validateWriting(input),
      error => error instanceof WritingError && error.message === code, code);
  }
  assert.equal(countWords("  un  deux\ntrois "), 3);
  assert.equal(countWords(""), 0);
});

const reply = args => async (url, init) => {
  assert.equal(url, "https://api.openai.com/v1/responses");
  const body = JSON.parse(init.body);
  assert.equal(body.store, false);
  assert.equal(body.tool_choice, "required");
  assert.match(body.input.at(-1).content[0].text, /avec le bus/);
  return Response.json({ status: "completed", output: [{
    type: "function_call", name: "correct", call_id: "w1", arguments: JSON.stringify(args),
  }] });
};

test("a correction returns typed errors, the fixed text and one next focus", async () => {
  const result = await correctWriting({
    key: "k", text: TEXT, topic: "", level: "a1",
    fetchImpl: reply({
      estimate: "a2",
      corrections: [{ original: "avec le bus", corrected: "en bus", type: "vocabulary",
        note: "교통수단은 en + 무관사예요." }],
      correctedText: "Hier je suis allé au travail en bus et je suis fatigué.",
      nextFocus: "교통수단 표현(en bus, à pied)을 먼저 고정하세요.",
    }),
  });
  assert.equal(result.words, 13);
  assert.equal(result.estimate, "a2");
  assert.equal(result.corrections[0].type, "vocabulary");
});

test("a malformed or quota answer never reaches the learner as a correction", async () => {
  const quota = async () => Response.json(
    { error: { code: "insufficient_quota" } }, { status: 429 });
  await assert.rejects(
    correctWriting({ key: "k", text: TEXT, topic: "", level: "a1", fetchImpl: quota }),
    error => error instanceof WritingError && error.message === "writing_quota" && error.status === 503);

  for (const args of [
    { estimate: "c1", corrections: [], correctedText: TEXT, nextFocus: "x" },
    { estimate: "a2", corrections: [{ original: "a", corrected: "b", type: "style", note: "n" }],
      correctedText: TEXT, nextFocus: "x" },
    { estimate: "a2", corrections: [], correctedText: "", nextFocus: "x" },
    { estimate: "a2", corrections: [], correctedText: TEXT, nextFocus: "x", extra: 1 },
  ]) {
    await assert.rejects(
      correctWriting({ key: "k", text: TEXT, topic: "", level: "a1", fetchImpl: reply(args) }),
      error => error instanceof WritingError && error.status === 502);
  }
  await assert.rejects(
    correctWriting({ key: "", text: TEXT, topic: "", level: "a1", fetchImpl: reply({}) }),
    error => error instanceof WritingError && error.status === 503);
});
