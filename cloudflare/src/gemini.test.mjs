import assert from "node:assert/strict";
import test from "node:test";
import { handleTools, tools } from "./gemini.js";

test("Gemini can search and switch modes with a single correlated reply per live call", () => {
  const modes = [], replies = [];
  assert.deepEqual(tools[0], { googleSearch: {} });
  const fn = tools[1].functionDeclarations[0];
  assert.equal(fn.behavior, "BLOCKING");
  assert.deepEqual(fn.parameters.properties.mode.enum, ["calm", "conversation", "immersion"]);
  const call = { id: "a", name: "set_mode", args: { mode: "calm" } };
  handleTools({
    toolCall: { functionCalls: [call, call, { ...call, id: "b", name: "camera" },
      { ...call, id: "c", args: { mode: "unknown" } }, { ...call, id: "d" }, null] },
    toolCallCancellation: { ids: ["d"] },
  }, value => replies.push(value), assert.fail, mode => {
    if (mode !== "calm") return false;
    modes.push(mode);
    return true;
  });
  assert.deepEqual(modes, ["calm"]);
  assert.equal(replies.length, 1);
  const items = replies[0].toolResponse.functionResponses;
  assert.deepEqual(items.map(item => item.id), ["a", "b", "c"]);
  assert.equal(items[0].response.result, "ok");
  assert.ok(items[1].response.error && items[2].response.error);
});

test("search sources preserve Google suggestions and skip unsafe destinations", () => {
  const suggestions = "<div>Google</div>";
  const links = [{ title: "Paris", url: "https://example.org/paris" }];
  const events = [];
  handleTools({ serverContent: { groundingMetadata: {
    groundingChunks: [{ web: { uri: links[0].url, title: "Paris" } }, null,
      { web: { uri: "javascript:alert(1)" } }, { web: { uri: "https://user@example.org" } }],
    searchEntryPoint: { renderedContent: suggestions },
  } } }, assert.fail, value => events.push(value), assert.fail);
  assert.deepEqual(events, [{ type: "sources", links, suggestions }]);
});
