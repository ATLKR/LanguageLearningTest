import test from "node:test";
import assert from "node:assert/strict";
import worker from "../index.worker.js";

// The first screen a returning learner sees is the portrait. It is a photograph
// of a face that changes when the avatar does, so it is worth a day of cache;
// the page itself must revalidate, or a deploy would wait for that day.
const env = {
  PUBLIC_ORIGIN: "https://tutor.example",
  ASSETS: { fetch: async () => new Response("body", { status: 200, headers: { "content-type": "image/webp" } }) },
};

const get = (path, headers = {}) => worker.fetch(new Request(env.PUBLIC_ORIGIN + path, { headers }), env);

test("the portrait is cached for a day while the page revalidates", async () => {
  for (const path of ["/practice/studio-lite.webp", "/practice/studio.webp",
    "/practice/expression.webp", "/practice/articulation.webp", "/practice/hand.webp"]) {
    const res = await get(path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("cache-control"), "public, max-age=86400", path);
  }
  for (const path of ["/practice/", "/practice/live.js", "/practice/style.css",
    "/practice/dist/scene.js", "/practice/index.html"]) {
    const res = await get(path);
    assert.equal(res.headers.get("cache-control"), "no-cache", path);
  }
});

test("every asset answer carries the same security headers", async () => {
  const res = await get("/practice/");
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
  assert.equal(res.headers.get("permissions-policy"), "microphone=(self), camera=(self)");
  const csp = res.headers.get("content-security-policy");
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /connect-src 'self' blob: wss:\/\/tutor\.example/);
});

test("the shell redirects, and API answers never leak past their guard", async () => {
  assert.equal((await get("/")).status, 302);
  assert.equal((await get("/")).headers.get("location"), env.PUBLIC_ORIGIN + "/practice/");
  assert.equal((await get("/practice")).status, 302);

  const health = await get("/healthz");
  assert.deepEqual(await health.json(), { ok: true });

  // The page is public; the lessons are not. Crawlers are told so twice.
  const robots = await get("/robots.txt");
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get("content-type"), /text\/plain/);
  assert.equal(await robots.text(), "User-agent: *\nDisallow: /\n");

  // A different origin is refused before anything else runs.
  const other = await worker.fetch(new Request("https://other.example/api/live"), { ...env, PUBLIC_ORIGIN: "https://tutor.example" });
  assert.equal(other.status, 403);

  // The socket paths are cross-site guarded before anything else, so a missing
  // Origin is refused even though the browser always sends one.
  for (const path of ["/api/live", "/api/live/stop"]) {
    const res = await get(path);
    assert.equal(res.status, 403, path);
    assert.deepEqual(await res.json(), { error: "invalid_origin" }, path);
  }

  // With the right Origin but no session, every API path is a sign-in prompt,
  // known or not — an unknown route must not answer 404 to a stranger.
  const sameOrigin = { origin: env.PUBLIC_ORIGIN };
  for (const path of ["/api/live", "/api/options", "/api/diagnostics", "/api/whatever"]) {
    const res = await get(path, sameOrigin);
    assert.equal(res.status, 401, path);
    assert.deepEqual(await res.json(), { error: "sign_in" }, path);
  }
});
