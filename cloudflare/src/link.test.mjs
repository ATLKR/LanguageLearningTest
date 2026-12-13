import assert from "node:assert/strict";
import { googleLink, readLink, seal, unseal } from "./link.js";

const env = {
  PUBLIC_ORIGIN: "https://tutor.example.test",
  SESSION_SECRET: crypto.randomUUID(),
  GOOGLE_CLIENT_ID: "synthetic-client",
  GOOGLE_CLIENT_SECRET: crypto.randomUUID(),
  GOOGLE_OWNER_EMAIL: "owner@example.com",
};
const owner = { sub: "owner" };
const other = { sub: "other" };
const request = (path, cookie = "") => new Request(env.PUBLIC_ORIGIN + path, { headers: { cookie } });
const login = await googleLink(request("/colab/login"), env, owner);
const flow = login.headers.get("set-cookie").split(";")[0];
const target = new URL(login.headers.get("location"));
const params = target.searchParams;
const path = "/colab/callback?code=mock&state=" + params.get("state");
const scope = "https://www.googleapis.com/auth/colaboratory";
assert.equal(target.origin, "https://accounts.google.com");
assert.equal(params.get("scope"), "openid email " + scope);
assert.equal(params.get("login_hint"), env.GOOGLE_OWNER_EMAIL);
assert.equal(params.get("access_type"), "online");
assert.equal(params.get("code_challenge_method"), "S256");
assert.equal(params.get("redirect_uri"), env.PUBLIC_ORIGIN + "/colab/callback");
assert.equal(target.href.includes(env.GOOGLE_CLIENT_SECRET), false);

const result = {
  scope: scope + " https://www.googleapis.com/auth/userinfo.email openid",
  access_token: crypto.randomUUID(), token_type: "Bearer", expires_in: 7200,
};
const userinfo = { email: env.GOOGLE_OWNER_EMAIL, email_verified: true };
let calls = 0;
globalThis.fetch = async (url, options) => {
  calls++;
  assert.equal(options.redirect, "manual");
  if (url === "https://openidconnect.googleapis.com/v1/userinfo") {
    assert.equal(options.headers.Authorization, "Bearer " + result.access_token);
    return Response.json(userinfo);
  }
  assert.equal(url, "https://oauth2.googleapis.com/token");
  const verifier = options.body.get("code_verifier");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  assert.equal(Buffer.from(digest).toString("base64url"), params.get("code_challenge"));
  return Response.json(result);
};
for (const [req, user] of [[request(path), owner], [request(path, flow), other],
                           [request(path + "x", flow), owner]]) {
  assert.equal((await googleLink(req, env, user)).status, 400);
}
const changed = { ...env, GOOGLE_OWNER_EMAIL: "other@example.com" };
const unset = { ...env, GOOGLE_OWNER_EMAIL: "" };
assert.equal((await googleLink(request("/colab/login"), unset, owner)).status, 503);
assert.equal((await googleLink(request(path, flow), changed, owner)).status, 400);
assert.equal(calls, 0);
const start = Date.now();
const response = await googleLink(request(path, flow), env, owner);
assert.equal(response.status, 303);
assert.equal(calls, 2);
assert.equal(response.headers.get("location"), "/");
const [removed, linked] = response.headers.getSetCookie();
assert.match(removed, /Max-Age=0/);
assert.match(linked, /^__Host-.*Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$/);
assert.equal(linked.includes(result.access_token), false);
assert.equal(linked.includes(env.GOOGLE_OWNER_EMAIL), false);
const cookie = linked.split(";")[0];
const read = await readLink(request("/", cookie), env, owner);
assert.equal(read.token, result.access_token);
assert.ok(read.expires >= start + 3600000 && read.expires <= Date.now() + 3600000);
assert.equal(await readLink(request("/", cookie), env, other), null);
assert.equal(await readLink(request("/", cookie), changed, owner), null);
assert.equal(await readLink(request("/", cookie), unset, owner), null);
assert.equal(await readLink(request("/", cookie + "x"), env, owner), null);
assert.equal(await unseal(env, cookie.split("=")[1]), null);
const receipt = await seal(env, { test: true }, Date.now() + 60000);
assert.deepEqual(await unseal(env, receipt), { test: true });
assert.equal(await unseal(env, await seal(env, {}, start - 1000)), null);
for (const invalid of ["openid", "email " + scope, "openid email profile " + scope]) {
  result.scope = invalid;
  assert.equal((await googleLink(request(path, flow), env, owner)).status, 502);
}
result.scope = "openid email " + scope;
assert.equal((await googleLink(request(path, flow), env, owner)).status, 303);
userinfo.email_verified = false;
assert.equal((await googleLink(request(path, flow), env, owner)).status, 403);
userinfo.email_verified = true;
userinfo.email = changed.GOOGLE_OWNER_EMAIL;
assert.equal((await googleLink(request(path, flow), env, owner)).status, 403);
