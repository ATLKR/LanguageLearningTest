import assert from "node:assert/strict";
import { googleLink, readLink, renewLink, seal, unseal } from "./link.js";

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
assert.equal(params.get("access_type"), "offline");
assert.equal(params.get("prompt"), "consent");
assert.equal(params.get("code_challenge_method"), "S256");
assert.equal(params.get("redirect_uri"), env.PUBLIC_ORIGIN + "/colab/callback");
assert.equal(target.href.includes(env.GOOGLE_CLIENT_SECRET), false);

const result = {
  scope: scope + " https://www.googleapis.com/auth/userinfo.email openid",
  access_token: crypto.randomUUID(), refresh_token: crypto.randomUUID(), token_type: "Bearer", expires_in: 7200,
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
  assert.equal(options.method, "POST");
  assert.equal(options.body.get("grant_type"), "authorization_code");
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
// A KV stand-in: a successful link mirrors the owner's grant for the app.
const store = new Map();
const kv = {
  put: async (name, value, options) => { store.set(name, { value, options }); },
  get: async (name, format) => {
    const entry = store.get(name);
    if (entry === undefined) return null;
    return format === "json" ? JSON.parse(entry.value) : entry.value;
  },
  delete: async name => { store.delete(name); },
};
env.KV = kv;
const start = Date.now();
const response = await googleLink(request(path, flow), env, owner);
assert.equal(response.status, 303);
assert.equal(calls, 2);
assert.equal(response.headers.get("location"), "/");
const [removed, linked] = response.headers.getSetCookie();
assert.match(removed, /Max-Age=0/);
assert.match(linked, /^__Host-.*Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=3600$/);
assert.equal(linked.includes(result.access_token), false);
assert.equal(linked.includes(result.refresh_token), false);
assert.equal(linked.includes(env.GOOGLE_OWNER_EMAIL), false);
const cookie = linked.split(";")[0];
const read = await readLink(request("/", cookie), env, owner);
assert.equal(read.token, result.access_token);
assert.equal(read.refresh, result.refresh_token);
assert.ok(read.expires >= start + 3600000 && read.expires <= Date.now() + 3600000);
const name = cookie.split("=")[0];
const old = { token: read.token, expires: read.expires };
const online = await seal(env, { ...old, sub: owner.sub, email: env.GOOGLE_OWNER_EMAIL }, old.expires, name);
assert.deepEqual(await readLink(request("/", name + "=" + online), env, owner), old);
const saved = JSON.parse(store.get("colab:owner").value);
assert.equal(saved.email, env.GOOGLE_OWNER_EMAIL);
assert.equal(saved.refresh, result.refresh_token);
assert.equal(store.get("colab:owner").options.expirationTtl, 365 * 24 * 60 * 60);
// The cookie stays bound to the session that earned it; the server copy is the
// app's, so a second signed-in device is not left without GPU.
assert.equal(await readLink(request("/", cookie), { ...env, KV: null }, other), null);
assert.equal((await readLink(request("/"), env, other)).token, result.access_token);
assert.equal(await readLink(request("/"), { ...env, KV: null }, other), null);
assert.equal(await readLink(request("/"), env, null), null);
// An expired server copy with no refresh grant is no link at all.
store.set("colab:owner", { value: JSON.stringify({
  email: env.GOOGLE_OWNER_EMAIL, token: result.access_token, expires: Date.now() - 1000,
}), options: {} });
assert.equal(await readLink(request("/"), env, other), null);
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
delete result.refresh_token;
assert.equal((await googleLink(request(path, flow), env, owner)).status, 502);
result.refresh_token = read.refresh;
userinfo.email_verified = false;
assert.equal((await googleLink(request(path, flow), env, owner)).status, 403);
userinfo.email_verified = true;
userinfo.email = changed.GOOGLE_OWNER_EMAIL;
assert.equal((await googleLink(request(path, flow), env, owner)).status, 403);

const fresh = { access_token: crypto.randomUUID(), expires_in: 1800, token_type: "Bearer" };
let reply = () => Response.json(fresh);
globalThis.fetch = async (url, options) => {
  assert.equal(url, "https://oauth2.googleapis.com/token");
  assert.equal(options.method, "POST");
  assert.equal(options.redirect, "manual");
  assert.deepEqual(Object.fromEntries(options.body), {
    client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET,
    grant_type: "refresh_token", refresh_token: read.refresh,
  });
  return reply();
};
const before = Date.now();
const renewed = await renewLink(env, read.refresh);
assert.equal(renewed.token, fresh.access_token);
assert.equal(renewed.refresh, read.refresh);
assert.ok(renewed.expires >= before + 1800000 && renewed.expires <= Date.now() + 1800000);
// A server copy about to expire is renewed in place, so the device that linked
// today is not the only one that works tomorrow.
store.set("colab:owner", { value: JSON.stringify({
  email: env.GOOGLE_OWNER_EMAIL, token: "stale", refresh: read.refresh, expires: before - 1000,
}), options: {} });
const pulled = await readLink(request("/"), env, other);
assert.equal(pulled.token, fresh.access_token);
assert.equal(pulled.refresh, read.refresh);
assert.equal(JSON.parse(store.get("colab:owner").value).token, fresh.access_token);
// Google revoking the grant should clear the copy instead of leaving it behind.
store.set("colab:owner", { value: JSON.stringify({
  email: env.GOOGLE_OWNER_EMAIL, token: "stale", refresh: read.refresh, expires: Date.now() - 1000,
}), options: {} });
reply = () => Response.json({ ...fresh, error: "invalid_grant" });
assert.equal(await readLink(request("/"), env, other), null);
assert.equal(store.has("colab:owner"), false);
const rotated = crypto.randomUUID();
reply = () => Response.json({ ...fresh, scope: result.scope, refresh_token: rotated });
assert.equal((await renewLink(env, read.refresh)).refresh, rotated);
await assert.rejects(renewLink(env, undefined), /다시 연결/);
for (const invalid of [
  { token_type: "Basic" }, { scope: "openid" }, { scope: result.scope + " profile" },
  { expires_in: 0 }, { expires_in: "3600" }, { refresh_token: null }, { access_token: "" },
  { error: "invalid_grant" },
]) {
  reply = () => Response.json({ ...fresh, ...invalid });
  await assert.rejects(renewLink(env, read.refresh), /권한이나 인증/);
}
for (const fail of [
  () => Response.json({ error: read.refresh }, { status: 400 }),
  () => Response.redirect("https://example.test/"),
  () => { throw Error(read.refresh); },
]) {
  reply = fail;
  await assert.rejects(renewLink(env, read.refresh), { message: "Google 인증 응답을 확인할 수 없습니다." });
}
