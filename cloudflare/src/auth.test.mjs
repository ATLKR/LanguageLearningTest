import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPair, exportJWK, SignJWT } from "jose";
import { handleAuth, readSession, FLOW_COOKIE } from "./auth.js";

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
  const time = t.mock.method(Date, "now", () => (now + week + 86400) * 1000);
  assert.equal((await readSession(env, request)).sub, "owner");
  time.mock.mockImplementation(() => (now + 31 * 86400) * 1000);
  assert.equal(await readSession(env, request), null);
});
