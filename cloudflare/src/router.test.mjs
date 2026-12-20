import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import worker, { LIVE_PARAMS } from "../index.worker.js";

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

  // The socket and mutating paths are cross-site guarded before anything else, so a missing
  // Origin is refused even though the browser always sends one.
  for (const path of ["/api/live", "/api/live/stop", "/api/live/webrtc", "/api/writing", "/api/gpu/warm", "/api/gpu/release"]) {
    const res = await get(path);
    assert.equal(res.status, 403, path);
    assert.deepEqual(await res.json(), { error: "invalid_origin" }, path);
  }

  // With the right Origin but no session, every API path is a sign-in prompt,
  // known or not — an unknown route must not answer 404 to a stranger.
  const sameOrigin = { origin: env.PUBLIC_ORIGIN };
  for (const path of ["/api/live", "/api/live/webrtc", "/api/options", "/api/diagnostics", "/api/gpu/status", "/api/gpu/warm", "/api/gpu/release", "/api/whatever"]) {
    const res = await get(path, sameOrigin);
    assert.equal(res.status, 401, path);
    assert.deepEqual(await res.json(), { error: "sign_in" }, path);
  }
});

// The page builds its socket URL with the level and the record switch on every
// connection. A router that allows only its first five parameters answers 400
// and no lesson can start, which is what happened before this test existed.
const secret = "test-secret-value-that-is-long-enough-32";
const b64 = text => Buffer.from(text).toString("base64url");

async function sessionCookie(payload) {
  const body = b64(JSON.stringify(payload));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)))
    .toString("base64url");
  return "__Host-camille_session=" + body + "." + sig;
}

async function socket(query) {
  const sent = [];
  const owner = {
    PUBLIC_ORIGIN: "https://tutor.example",
    SESSION_SECRET: secret,
    OWNER_SUB: "owner-1",
    OPENAI_API_KEY: "sk-test",
    GEMINI_API_KEY: "test-gemini",
    LESSON: {
      getByName: () => ({
        fetch: async request => { sent.push(request.url); return new Response("ok"); },
      }),
    },
  };
  const cookie = await sessionCookie({
    sub: "owner-1", email: "learner@example.com", emailVerified: true, name: "",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const res = await worker.fetch(new Request(owner.PUBLIC_ORIGIN + "/api/live?" + query, {
    headers: { cookie, origin: owner.PUBLIC_ORIGIN, upgrade: "websocket" },
  }), owner);
  return { res, sent };
}

test("the socket accepts the parameters the page sends", async () => {
  for (const query of [
    "provider=openai&gpu=0&continuous=1",
    "provider=openai&gpu=0&continuous=1&transport=webrtc",
    "provider=openai&gpu=0&continuous=1&transport=ws",
    "provider=gemini&gpu=0&continuous=1&level=b1",
    "provider=openai&gpu=0&continuous=1&level=&memory=0",
    "provider=openai&gpu=0&continuous=1&level=b2&memory=1&transport=webrtc",
  ]) {
    const { res, sent } = await socket(query);
    assert.equal(res.status, 200, query);
    assert.equal(sent.length, 1, query);
  }
});

test("a parameter the page never sends is still refused, and so is a bad value", async () => {
  for (const query of [
    "provider=openai&gpu=0&continuous=1&speed=2",
    "provider=openai&gpu=0&continuous=1&level=c1",
    "provider=openai&gpu=0&continuous=1&memory=yes",
    "provider=openai&gpu=0&continuous=1&level=b1&level=b2",
    "provider=openai&provider=gemini&gpu=0&continuous=1",
    "provider=gemini&gpu=0&continuous=1&transport=webrtc",
    "provider=openai&gpu=0&continuous=0&transport=webrtc",
    "provider=openai&gpu=0&continuous=1&transport=sip",
  ]) {
    const { res, sent } = await socket(query);
    assert.equal(res.status, 400, query);
    assert.deepEqual(await res.json(), { error: "invalid_options" }, query);
    assert.equal(sent.length, 0, query);
  }
});

// The list here and the page's builder are two files that must agree. Reading the
// page's own source is the only check that survives someone editing one of them.
test("every key the page puts on the socket is one the router allows", async () => {
  const source = await readFile(new URL("../public/practice/live.js", import.meta.url), "utf8");
  const start = source.indexOf("new URL('/api/live'");
  const end = source.indexOf("new WebSocket(url)", start);
  assert.ok(start > 0 && end > start, "the socket builder moved");
  const keys = [...source.slice(start, end).matchAll(/searchParams\.set\('([^']+)'/g)].map(m => m[1]);

  // The page always names these on every connection; an empty or short list means
  // the slice missed the builder rather than that the page stopped sending them.
  for (const key of ["provider", "gpu", "continuous", "level", "memory"]) {
    assert.ok(keys.includes(key), key + " is no longer sent");
  }
  for (const key of keys) {
    assert.ok(LIVE_PARAMS.includes(key), key + " is sent by the page but not allowed by the router");
  }
});

test("GPU pre-warm, status, and release routes enforce owner, origin, method, and Colab link without leaking tokens", async () => {
  const forwarded = [];
  const baseEnv = {
    PUBLIC_ORIGIN: "https://tutor.example",
    SESSION_SECRET: secret,
    OWNER_SUB: "owner-1",
    GOOGLE_CLIENT_ID: "cid",
    GOOGLE_CLIENT_SECRET: "csecret",
    GOOGLE_OWNER_EMAIL: "owner@example.com",
    KV: {
      get: async key => key === "colab:owner"
        ? { email: "owner@example.com", token: "secret-google-token", expires: Date.now() + 3600000 }
        : null,
    },
    LESSON: {
      getByName: () => ({
        fetch: async request => {
          forwarded.push({
            method: request.method,
            url: request.url,
            sub: request.headers.get("x-lesson-sub"),
            hasCookie: !!request.headers.get("cookie"),
          });
          return Response.json({ state: "warming", phase: "gpu", message: "Colab GPU 준비 중" });
        },
      }),
    },
  };
  const ownerCookie = await sessionCookie({
    sub: "owner-1", email: "owner@example.com", emailVerified: true, name: "",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const guestCookie = await sessionCookie({
    sub: "guest-2", email: "guest@example.com", emailVerified: true, name: "",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  // Non-owner is refused on every GPU route.
  for (const [method, path] of [["POST", "/api/gpu/warm"], ["GET", "/api/gpu/status"], ["POST", "/api/gpu/release"]]) {
    const res = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + path, {
      method, headers: { cookie: guestCookie, origin: baseEnv.PUBLIC_ORIGIN },
    }), baseEnv);
    assert.equal(res.status, 403, path);
    assert.deepEqual(await res.json(), { error: "owner_only" }, path);
  }

  // Wrong HTTP methods are rejected before reaching the Durable Object.
  assert.equal((await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/warm", {
    method: "GET", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), baseEnv)).status, 405);
  assert.equal((await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/release", {
    method: "GET", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), baseEnv)).status, 405);
  assert.equal((await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/status", {
    method: "POST", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), baseEnv)).status, 405);

  // Unlinked Colab cannot start pre-warm.
  const unlinked = { ...baseEnv, KV: { get: async () => null } };
  const noLink = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/warm", {
    method: "POST", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), unlinked);
  assert.equal(noLink.status, 403);
  assert.deepEqual(await noLink.json(), { error: "link_colab" });
  assert.equal(forwarded.length, 0);

  // Owner with valid Colab link can warm, inspect status, and release; tokens never leak to the browser.
  const warmRes = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/warm?extra=1", {
    method: "POST", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), baseEnv);
  assert.equal(warmRes.status, 200);
  const warmText = await warmRes.text();
  assert.doesNotMatch(warmText, /secret-google-token/);
  assert.equal(forwarded[0].url, baseEnv.PUBLIC_ORIGIN + "/api/gpu/warm");
  assert.equal(forwarded[0].sub, "owner-1");
  assert.equal(forwarded[0].hasCookie, true);

  const statusRes = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/status?foo=bar", {
    method: "GET", headers: { cookie: ownerCookie },
  }), baseEnv);
  assert.equal(statusRes.status, 200);
  assert.equal(forwarded[1].url, baseEnv.PUBLIC_ORIGIN + "/api/gpu/status");

  const relRes = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/gpu/release", {
    method: "POST", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), baseEnv);
  assert.equal(relRes.status, 200);
  assert.equal(forwarded[2].url, baseEnv.PUBLIC_ORIGIN + "/api/gpu/release");
});

test("WebRTC SDP relay route enforces origin, owner gate, method, body bounds, and API key secrecy", async () => {
  const forwarded = [];
  const baseEnv = {
    PUBLIC_ORIGIN: "https://tutor.example",
    SESSION_SECRET: secret,
    OWNER_SUB: "owner-1",
    OPENAI_API_KEY: "sk-super-secret-openai-key",
    LESSON: {
      getByName: () => ({
        fetch: async request => {
          forwarded.push({
            method: request.method,
            url: request.url,
            sub: request.headers.get("x-lesson-sub"),
            body: await request.text(),
          });
          return Response.json({ sdp: "v=0\r\n", sessionId: "live_1", remainingSeconds: 1800 });
        },
      }),
    },
  };
  const ownerCookie = await sessionCookie({
    sub: "owner-1", email: "owner@example.com", emailVerified: true, name: "",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  const guestCookie = await sessionCookie({
    sub: "guest-2", email: "guest@example.com", emailVerified: true, name: "",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  // Non-owner cannot relay SDP.
  const guestRes = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/live/webrtc", {
    method: "POST",
    headers: { cookie: guestCookie, origin: baseEnv.PUBLIC_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ sdp: "v=0\r\n", token: "tok" }),
  }), baseEnv);
  assert.equal(guestRes.status, 403);
  assert.deepEqual(await guestRes.json(), { error: "owner_only" });

  // Wrong HTTP method, content-type, or missing OpenAI key are refused before reaching the DO.
  const getRes = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/live/webrtc", {
    method: "GET", headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN },
  }), baseEnv);
  assert.equal(getRes.status, 405);

  const badType = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/live/webrtc", {
    method: "POST",
    headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN, "content-type": "text/plain" },
    body: "v=0\r\n",
  }), baseEnv);
  assert.equal(badType.status, 400);

  const noKey = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/live/webrtc", {
    method: "POST",
    headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ sdp: "v=0\r\n", token: "tok" }),
  }), { ...baseEnv, OPENAI_API_KEY: "" });
  assert.equal(noKey.status, 503);
  assert.deepEqual(await noKey.json(), { error: "provider_unavailable" });
  assert.equal(forwarded.length, 0);

  // Valid owner POST forwards cleanly to the owner Durable Object and never leaks the API key.
  const okRes = await worker.fetch(new Request(baseEnv.PUBLIC_ORIGIN + "/api/live/webrtc?ignored=1", {
    method: "POST",
    headers: { cookie: ownerCookie, origin: baseEnv.PUBLIC_ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ sdp: "v=0\r\n", token: "tok-1" }),
  }), baseEnv);
  assert.equal(okRes.status, 200);
  const text = await okRes.text();
  assert.doesNotMatch(text, /sk-super-secret-openai-key/);
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].url, baseEnv.PUBLIC_ORIGIN + "/api/live/webrtc");
  assert.equal(forwarded[0].sub, "owner-1");
  assert.deepEqual(JSON.parse(forwarded[0].body), { sdp: "v=0\r\n", token: "tok-1" });
});
