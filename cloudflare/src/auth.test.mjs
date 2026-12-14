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
  assert.equal((await send("/api/diagnostics")).status, 403);
  assert.equal((await send(stop, "POST")).status, 403);
  env.OWNER_SUB = "owner";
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
  assert.equal(calls.length, 3);
  for (const req of calls) {
    assert.equal(req.headers.get("x-lesson-sub"), "owner");
    assert.equal(req.headers.has("cookie"), false);
  }
  const time = t.mock.method(Date, "now", () => (now + week + 86400) * 1000);
  assert.equal((await readSession(env, request)).sub, "owner");
  time.mock.mockImplementation(() => (now + 31 * 86400) * 1000);
  assert.equal(await readSession(env, request), null);
});

test("login starts the PKCE flow the callback claims, and logout clears the session", async () => {
  const env = {
    PUBLIC_ORIGIN: "https://tutor.example", AUTH_ISSUER: "https://issuer.example",
    SSO_CLIENT_ID: "tutor", SESSION_SECRET: crypto.randomUUID(),
    AUTH_SCOPES: "openid profile email offline_access",
  };
  const written = new Map();
  env.KV = { put: async (key, value) => { written.set(key, value); }, get: async () => null, delete: async () => {} };

  const b64url = bytes => btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sha256 = async text =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

  const url = new URL("/auth/login", env.PUBLIC_ORIGIN);
  const res = await handleAuth(new Request(url), env, url);
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get("location"));
  assert.equal(target.origin + target.pathname, "https://issuer.example/oauth/authorize");
  assert.equal(target.searchParams.get("response_type"), "code");
  assert.equal(target.searchParams.get("client_id"), "tutor");
  assert.equal(target.searchParams.get("redirect_uri"), "https://tutor.example/auth/callback");
  assert.equal(target.searchParams.get("scope"), "openid profile email offline_access");
  assert.equal(target.searchParams.get("resource"), "https://tutor.example");
  assert.equal(target.searchParams.get("code_challenge_method"), "S256");
  const state = target.searchParams.get("state");
  assert.ok(state && state.length >= 40);

  // A __Host- cookie is dropped by the browser without Path=/ and Secure.
  const flowCookie = res.headers.get("set-cookie");
  assert.match(flowCookie, /^__Host-camille_flow=/);
  assert.match(flowCookie, /Path=\//);
  assert.match(flowCookie, /Secure/);
  assert.match(flowCookie, /HttpOnly/);
  assert.match(flowCookie, new RegExp("=" + state + ";"));

  // The verifier behind the challenge is the one the provider will hash.
  const stored = JSON.parse(written.get("flow:" + b64url(await sha256(state))));
  assert.equal(stored.redirectUri, "https://tutor.example/auth/callback");
  assert.ok(stored.exp > Date.now());
  assert.equal(b64url(await sha256(stored.verifier)), target.searchParams.get("code_challenge"));

  // Every login gets its own state and verifier.
  const again = new URL("/auth/login", env.PUBLIC_ORIGIN);
  const second = new URL((await handleAuth(new Request(again), env, again)).headers.get("location"));
  assert.notEqual(second.searchParams.get("state"), state);
  assert.equal(written.size, 2);

  const out = new URL("/auth/logout", env.PUBLIC_ORIGIN);
  const cleared = await handleAuth(new Request(out), env, out);
  assert.equal(cleared.status, 302);
  assert.equal(cleared.headers.get("location"), "/");
  assert.match(cleared.headers.get("set-cookie"), /^__Host-camille_session=;/);
  assert.match(cleared.headers.get("set-cookie"), /Max-Age=0/);

  // Without an issuer, a client id and a secret there is nothing to start.
  const bare = { PUBLIC_ORIGIN: env.PUBLIC_ORIGIN };
  assert.equal((await handleAuth(new Request(url), bare, url)).status, 503);
});

test("every way the callback can fail keeps its own code and status", async () => {
  const env = {
    PUBLIC_ORIGIN: "https://tutor.example", AUTH_ISSUER: "https://issuer.example",
    SSO_CLIENT_ID: "tutor", SESSION_SECRET: crypto.randomUUID(),
  };
  const flow = overrides => JSON.stringify({
    exp: Date.now() + 60000, verifier: "verifier",
    redirectUri: "https://tutor.example/auth/callback", ...overrides,
  });

  const call = async ({ stored = flow(), cookie = FLOW_COOKIE + "=flow", query = "code=test&state=flow", respond } = {}) => {
    env.KV = { get: async () => stored, delete: async () => {} };
    const original = globalThis.fetch;
    if (respond) globalThis.fetch = respond;
    try {
      const url = new URL("/auth/callback?" + query, env.PUBLIC_ORIGIN);
      const res = await handleAuth(new Request(url, { headers: cookie ? { cookie } : {} }), env, url);
      const body = await res.json().catch(() => ({}));
      return { status: res.status, error: body.error, cookie: res.headers.get("set-cookie") };
    } finally {
      globalThis.fetch = original;
    }
  };

  // The flow record is the only thing binding the browser to the code.
  const missingFlow = await call({ stored: null });
  assert.deepEqual([missingFlow.status, missingFlow.error], [400, "AUTH_FLOW_CLAIM"]);
  const brokenFlow = await call({ stored: "not json" });
  assert.deepEqual([brokenFlow.status, brokenFlow.error], [400, "AUTH_FLOW_CLAIM"]);
  const expired = await call({ stored: flow({ exp: Date.now() - 1 }) });
  assert.deepEqual([expired.status, expired.error], [400, "AUTH_FLOW_EXPIRED"]);

  // A state that does not match the cookie is not our callback.
  const mismatch = await call({ cookie: FLOW_COOKIE + "=other" });
  assert.deepEqual([mismatch.status, mismatch.error], [400, "AUTH_CALLBACK_VALIDATION"]);
  assert.match(mismatch.cookie, /Max-Age=0/);
  assert.deepEqual([(await call({ query: "state=flow" })).error], ["AUTH_CALLBACK_VALIDATION"]);

  // The provider exchange has three distinct failures.
  assert.equal((await call({ respond: async () => { throw new Error("offline"); } })).error, "AUTH_TOKEN_EXCHANGE");
  const refused = await call({ respond: async () => new Response("no", { status: 500 }) });
  assert.deepEqual([refused.status, refused.error], [502, "AUTH_TOKEN_EXCHANGE_500"]);
  assert.equal((await call({ respond: async () => Response.json({}) })).error, "AUTH_TOKEN_RESPONSE");
  const garbage = await call({ respond: async () => new Response("<html>", { status: 200 }) });
  assert.deepEqual([garbage.status, garbage.error], [502, "AUTH_TOKEN_RESPONSE"]);

  // Anything else under /auth is the router's business.
  const unknown = new URL("/auth/unknown", env.PUBLIC_ORIGIN);
  assert.equal(await handleAuth(new Request(unknown), env, unknown), null);

  // A token that does not verify is not a login.
  const unverifiable = await call({
    respond: async input => String(input).includes("jwks")
      ? Response.json({ keys: [] })
      : Response.json({ access_token: "not-a-token" }),
  });
  assert.deepEqual([unverifiable.status, unverifiable.error], [401, "AUTH_TOKEN_VERIFICATION"]);
});
