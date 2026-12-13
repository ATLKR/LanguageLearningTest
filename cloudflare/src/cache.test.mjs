import assert from "node:assert/strict";
import { cacheAccess, cacheRequest } from "./cache.js";
import { seal } from "./link.js";

const env = { PUBLIC_ORIGIN: "https://example.com", SESSION_SECRET: crypto.randomUUID() };
await assert.rejects(cacheAccess(env));
let key;
env.AVATAR_CACHE = { async get(name) { key = name; return { body: "model" }; } };
const { url, token, digest } = await cacheAccess(env);
const get = (bearer, suffix = "", method = "GET") => cacheRequest(new Request(url + suffix, {
  headers: { Authorization: "Bearer " + bearer }, method,
}), env);
assert.equal((await get("bad")).status, 401);
assert.equal((await get(await seal(env, {digest}, Date.now()+60000))).status, 401);
assert.equal((await get(token,"?other")).status, 404);
assert.equal((await get(token,"","PUT")).status, 405);
assert.equal(key, undefined);
const response = await get(token);
assert.equal(response.status, 200);
assert.equal(await response.text(), "model");
assert.equal(key, "weights/" + digest + "/0");
assert.match(response.headers.get("Cache-Control"), /no-store/);
