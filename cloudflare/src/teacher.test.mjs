import test from "node:test";
import assert from "node:assert/strict";
import { teacher, levelNote, levels, modes, expressions, gestures, avatarCue } from "./teacher.js";

// The caption extractor lifts « … » out of what the tutor says, so the prompt has
// to ask for them — otherwise the phrase list depends on luck.
test("the tutor is told to mark the expression worth reusing", () => {
  assert.match(teacher, /« and »/);
  assert.match(teacher, /at most one per turn/);
  // The marks are punctuation for the caption, not something to pronounce.
  assert.match(teacher, /say the words without naming them/);
});

test("a chosen level adds its note, and an unknown one adds nothing", () => {
  for (const level of levels) {
    const note = levelNote(level);
    assert.ok(note.startsWith("\n\n"), level + " note is not separated from the prompt");
    assert.ok(note.length > 80, level + " note is too thin to steer a lesson");
  }
  for (const level of ["", "a2", "c1", undefined, null, 42]) assert.equal(levelNote(level), "");
});

test("cues are accepted only with a known expression and gesture", () => {
  for (const expression of expressions) {
    for (const gesture of gestures) {
      assert.deepEqual(avatarCue({ expression, gesture }), { type: "cue", expression, gesture });
    }
  }
  for (const bad of [{ expression: "smile", gesture: "clap" }, { expression: "laugh", gesture: "none" },
                     { expression: "", gesture: "" }, {}]) {
    assert.equal(avatarCue(bad), undefined);
  }
  assert.deepEqual(modes, ["calm", "conversation", "immersion"]);
});
