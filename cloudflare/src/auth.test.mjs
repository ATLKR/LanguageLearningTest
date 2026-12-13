import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { handleAuth, readSession, FLOW_COOKIE } from "./auth.js";
import worker from "../index.worker.js";

test("issuer controls token expiry and the signed browser session outlives one week", async t => {
  const now = Math.floor(Date.now() / 1000);
  const week = 7 * 86400;
  const env = {
    PUBLIC_ORIGIN: "https://tutor.example", AUTH_ISSUER: "https://issuer.example",
    SSO_CLIENT_ID: "tutor", SESSION_SECRET: crypto.randomUUID(),
    KV: { get: async () => JSON.stringify({ exp: Date.now() + 60000, verifier: "example" }), delete: async () => {} },
  };
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  let token;
  t.mock.method(globalThis, "fetch", async input => {
    if (String(input) === env.AUTH_ISSUER + "/oauth/token") return Response.json({ access_token: token });
    assert.equal(String(input), env.AUTH_ISSUER + "/.well-known/jwks.json");
    return Response.json({ keys: [jwk] });
  });
  async function callback(overrides) {
    token = await new SignJWT({
      sub: "owner", emailVerified: true, client_id: env.SSO_CLIENT_ID, token_use: "access",
      iss: env.AUTH_ISSUER, aud: env.PUBLIC_ORIGIN, iat: now, exp: now + week, ...overrides,
    }).setProtectedHeader({ alg: "RS256" }).sign(privateKey);
    const url = new URL("/auth/callback?code=test&state=flow", env.PUBLIC_ORIGIN);
    return handleAuth(new Request(url, { headers: { cookie: FLOW_COOKIE + "=flow" } }), env, url);
  }
  const accepted = await callback({});
  assert.equal(accepted.status, 302);
  const cookie = accepted.headers.get("set-cookie").split(";")[0];
  assert.equal((await readSession(env, new Request(env.PUBLIC_ORIGIN, { headers: { cookie } }))).emailVerified, true);
  assert.equal((await callback({ iat: now - week - 1, exp: now + week })).status, 302);
  for (const mismatch of [{ iat: now - week, exp: now - 1 }, { iat: now + 3600 },
    { client_id: "other" }, { aud: "other" }, { token_use: "id" }]) {
    assert.equal((await callback(mismatch)).status, 401);
  }
  assert.match(accepted.headers.get("set-cookie"), /Max-Age=2592000/);
  const request = new Request(env.PUBLIC_ORIGIN, { headers: { cookie } });
  const room = crypto.randomUUID();
  const open = "/api/live?provider=gemini&continuous=1&gpu=1&room=" + room;
  const stop = "/api/live/stop?room=" + room;
  const send = (path, method = "GET", origin = env.PUBLIC_ORIGIN) => worker.fetch(new Request(
    env.PUBLIC_ORIGIN + path, { method, headers: { cookie, origin, Upgrade:"websocket", "x-lesson-sub":"spoof" } }
  ), env);
  const calls = [];
  env.LESSON = { getByName: () => ({ fetch(req) {
    calls.push(req);
    return new Response(null, { status: 204 });
  } }) };
  env.GEMINI_API_KEY = "fixture";
  env.OPENAI_API_KEY = "fixture";
  const fast = "/api/live?provider=openai&gpu=0&continuous=1&check=astra-fast-once";
  assert.equal((await send(fast)).status, 403);
  assert.equal((await send("/api/diagnostics")).status, 403);
  assert.equal((await send(stop, "POST")).status, 403);
  env.OWNER_SUB = "owner";
  assert.equal((await send(fast, "GET", "https://other.example")).status, 403);
  for (const invalid of [fast + "&resume=1", fast + "&room=" + room, fast + "&check=astra-fast-once",
    fast.replace("openai", "gemini"), fast.replace("gpu=0", "gpu=1"), fast.replace("continuous=1", "continuous=0"),
    fast.replace("astra-fast-once", "other"), fast + "&service_tier=fast"]) {
    assert.equal((await send(invalid)).status, 400);
  }
  assert.equal((await send(stop, "POST", "https://other.example")).status, 403);
  assert.equal((await send(stop)).status, 405);
  assert.equal((await send("/api/live/stop?room=x", "POST")).status, 400);
  assert.equal((await send(open + "&resume=1&room=" + room)).status, 400);
  assert.equal((await send(open + "&resume=0")).status, 400);
  assert.equal((await send(open)).status, 403);
  assert.equal(calls.length, 0);
  // An existing lesson may have refreshed its grant since the phone cookie expired.
  assert.equal((await send(open + "&resume=1")).status, 204);
  assert.equal((await send(stop, "POST")).status, 204);
  assert.equal((await send("/api/diagnostics")).status, 204);
  assert.equal((await send(fast)).status, 204);
  assert.equal(calls.length, 4);
  for (const req of calls) {
    assert.equal(req.headers.get("x-lesson-sub"), "owner");
    assert.equal(req.headers.has("cookie"), false);
  }
  const time = t.mock.method(Date, "now", () => (now + week + 86400) * 1000);
  assert.equal((await readSession(env, request)).sub, "owner");
  time.mock.mockImplementation(() => (now + 31 * 86400) * 1000);
  assert.equal(await readSession(env, request), null);
});
