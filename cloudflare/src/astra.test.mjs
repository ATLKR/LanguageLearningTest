import test from "node:test";
import assert from "node:assert/strict";
import { understand } from "./astra.js";

const turn = {
  key: "example", instructions: "Teach French.", mode: "conversation",
  history: [{ role: "assistant", content: "Bonjour !" }], audio: "AQD//w==", frames: ["/9j/2Q=="],
};
const lesson = { mode: "calm", transcript: "천천히 해 줘", speech: "D’accord, on ralentit." };
const action = { ...lesson, expression: "nod", gesture: "none" };
const call = { type: "function_call", name: "teach", call_id: "c1", arguments: JSON.stringify(action) };

test("Astra receives one original audio clip and ordered opt-in images, then delivers a single teaching action", async t => {
  const result = { status: "completed", output: [
    { type: "web_search_call", action: { sources: [{ url: "https://example.test/" }, { url: "javascript:void(0)" }] } },
    { type: "message", content: [{ type: "output_text", annotations: [
      { type: "url_citation", title: "Example", url: "https://example.test/" },
    ] }] }, call,
  ] };
  const request = t.mock.method(globalThis, "fetch", async () => Response.json(result));
  const output = await understand(turn);
  assert.deepEqual(output, { ...lesson, cue: { type: "cue", expression: "nod", gesture: "none" },
    links: [{ title: "Example", url: "https://example.test/" }] });
  assert.equal(request.mock.callCount(), 1);
  const [url, init] = request.mock.calls[0].arguments;
  assert.equal(url, "https://api.openai.com/v1/responses");
  assert.equal(init.redirect, "manual");
  const body = JSON.parse(init.body);
  assert.equal(body.model, "gpt-6.3-astra");
  assert.equal(body.store, false);
  assert.deepEqual(body.prompt_cache_options, { mode: "explicit", ttl: "30m" });
  assert.equal(body.input[0].role, "developer");
  assert.equal(body.input[0].content[0].prompt_cache_breakpoint.mode, "explicit");
  assert.deepEqual(body.input[1], turn.history[0]);
  const content = body.input.at(-1).content;
  assert.deepEqual(content.find(c => c.type === "input_audio"), {
    type: "input_audio", audio_url: "data:audio/pcm;base64,AQD//w==", format: { type: "audio/pcm", sample_rate: 16000 },
  });
  assert.equal(content.find(c => c.type === "input_image").image_url, "data:image/jpeg;base64,/9j/2Q==");
  assert.ok(body.tools.some(x => x.type === "web_search"));
  assert.ok(body.tools.some(x => x.name === "teach" && x.strict));
  result.output.splice(1, 1);
  const audioOnly = await understand({ ...turn, frames: [] });
  assert.deepEqual(audioOnly.links, [{ title: "example.test", url: "https://example.test/" }]);
  assert.doesNotMatch(request.mock.calls[1].arguments[1].body, /input_image|\/9j\/2Q==/);
});

test("a static camera frame is sent once, and only known nonnegative usage counts are logged", async t => {
  const log = t.mock.method(console, "log", () => {});
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({
    status: "completed", output: [call], usage: {
      input_tokens: 1500, input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 0 },
      output_tokens: 70, output_tokens_details: { reasoning_tokens: 20 }, extra: "private",
    },
  }));
  await understand({ ...turn, frames: Array(4).fill(turn.frames[0]) });
  const content = JSON.parse(request.mock.calls[0].arguments[1].body).input.at(-1).content;
  assert.deepEqual(content.slice(2).map(x => x.type), ["input_image", "input_text", "input_text", "input_text"]);
  const [{ durationMs, ...fields }] = log.mock.calls[0].arguments;
  assert.deepEqual(fields, { event: "astra.http", stage: "completed", status: 200,
    inputTokens: 1500, cachedTokens: 1024, cacheWriteTokens: 0, outputTokens: 70, reasoningTokens: 20 });
  request.mock.mockImplementation(async () => Response.json({
    status: "completed", output: [call], usage: { input_tokens: "private", output_tokens: -1 },
  }));
  await understand(turn);
  const [{ durationMs: ignored, ...safe }] = log.mock.calls[1].arguments;
  assert.deepEqual(safe, { event: "astra.http", stage: "completed", status: 200 });
});

test("Fast changes only the request tier and logs validated processing and effective tier", async t => {
  const log = t.mock.method(console, "log", () => {});
  const request = t.mock.method(globalThis, "fetch");
  for (const [tier, ms, actual, measured] of [["fast", "125", "fast", 125], ["priority", "0", "priority", 0],
    ["default", "private", "default"], ["private", "123ms", "unknown"], [undefined, "-3", "unknown"]]) {
    request.mock.mockImplementation(async () => Response.json({
      status: "completed", service_tier: tier, output: [call],
    }, { headers: { "openai-processing-ms": ms } }));
    if (!request.mock.callCount()) await understand(turn);
    await understand({ ...turn, fastCheck:true });
    const body = index => JSON.parse(request.mock.calls.at(index).arguments[1].body);
    assert.deepEqual(body(-1), { ...body(0), service_tier:"fast" });
    const [{ durationMs, ...fields }] = log.mock.calls.at(-1).arguments;
    assert.deepEqual(fields, { event:"astra.http", stage:"completed", status:200,
      requestedTier:"fast", serviceTier:actual, ...(measured !== undefined && { processingMs:measured }) });
  }
  assert.equal(request.mock.callCount(), 6);
});

test("a hosted search that returns a final answer needs no second API call", async t => {
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({ status: "completed", output: [
    { type: "web_search_call", status: "completed", action: { sources: [{ url: "https://example.com/" }] } },
    { type: "message", role: "assistant", content: [{ type: "output_text", text: "C’est ouvert." }] },
  ] }));
  const result = await understand(turn);
  assert.equal(request.mock.callCount(), 1);
  assert.equal(result.speech, "C’est ouvert.");
  assert.equal(result.links[0].url, "https://example.com/");
});

test("malformed or ambiguous results fail closed and the app never echoes provider errors", async t => {
  const fetch = t.mock.method(globalThis, "fetch");
  for (const output of [[], [call, call], [{ ...call, arguments: "{" }], [{ ...call, name: "other" }], [{ ...call, status: "incomplete" }],
    [{ ...call, arguments: JSON.stringify({ ...action, mode: "other" }) }],
    [{ ...call, arguments: JSON.stringify({ ...action, expression: "amused", withAudio: true }) }],
    [{ ...call, arguments: JSON.stringify({ ...action, gesture: "upload" }) }]]) {
    fetch.mock.mockImplementation(async () => Response.json({ status: "completed", output }));
    await assert.rejects(understand(turn), /Astra/);
  }
  fetch.mock.mockImplementation(async () => Response.json({ status: "incomplete", output: [call] }));
  await assert.rejects(understand(turn), /Astra/);
  fetch.mock.mockImplementation(async () => Response.json({ error: { code: "insufficient_quota", message: "private" } }, { status: 429 }));
  await assert.rejects(understand(turn), e => /잔액|할당량/.test(e.message) && !e.message.includes("private"));
  fetch.mock.mockImplementation(async () => { throw Error("private"); });
  await assert.rejects(understand(turn), e => /Astra/.test(e.message) && !e.message.includes("private"));
});

test("a failed Astra request never follows redirects, retries or logs payloads", async t => {
  const log = t.mock.method(console, "log", () => {});
  const request = t.mock.method(globalThis, "fetch");
  const valid = { status: "completed", output: [call] };
  const error = { code: "private", type: "invalid_request_error", param: "input", message: "private" };
  for (const [reply, stage, status, fields = {}] of [
    [() => { throw Error("private"); }, "fetch", 0],
    [() => Response.json(valid, { status: 307, headers: { Location: "https://example.test/private" } }), "http", 307],
    [() => Response.json({ error }, { status: 400 }), "http", 400, { code: "invalid_request_error", param: "input" }],
    [() => new Response(JSON.stringify(valid)), "decode", 200],
    [() => new Response("{", { headers: { "content-type": "application/json" } }), "decode", 200],
    [() => Response.json({ ...valid, error: { param: "private", code: "private" } }), "response", 200],
    [() => Response.json({ ...valid, output: [{ ...call, call_id: 1 }] }), "output", 200],
  ]) {
    request.mock.mockImplementation(async () => reply());
    await assert.rejects(understand(turn), e => /Astra/.test(e.message) && !e.message.includes("private"));
    assert.equal(request.mock.callCount(), 1);
    assert.equal(log.mock.callCount(), 1);
    const [{ durationMs, ...record }] = log.mock.calls[0].arguments;
    assert.ok(Number.isFinite(durationMs) && durationMs >= 0);
    assert.deepEqual(record, { event: "astra.http", stage, status, ...fields });
    log.mock.resetCalls();
    request.mock.resetCalls();
  }
});

test("a late result after interruption never becomes a spoken turn", async t => {
  const controller = new AbortController();
  t.mock.method(globalThis, "fetch", async () => {
    controller.abort();
    return Response.json({ status: "completed", output: [call] });
  });
  await assert.rejects(understand({ ...turn, signal: controller.signal }), { name: "AbortError" });
});
