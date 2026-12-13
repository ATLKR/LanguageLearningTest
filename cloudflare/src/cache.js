import { seal, unseal } from "./link.js";

// Converted from Lumonopolis/lipsync-2d (Apache-2.0). This route is read-only
// and only serves the pinned weights, never conversation data or a bucket list.
const digest = "39cc671e9c89d3faa22ec446e42a53e1c71b4c27343b3599609c797b3455717b";
const audience = "camille-lips-v1";
const path = "/api/cache/lips";

export async function cacheAccess(env) {
  if (!env.AVATAR_CACHE) throw Error("GPU 입 모양 모델이 설정되지 않았어요.");
  const token = await seal(env, { digest }, Date.now() + 3 * 60000, audience);
  return { url: env.PUBLIC_ORIGIN + path, digest, token };
}

export async function cacheRequest(request, env) {
  const reply = (status, body = null) => new Response(body, {
    status, headers: { "Cache-Control": "private, no-store", "Content-Type": "application/octet-stream" },
  });
  if (!env.AVATAR_CACHE || request.url !== env.PUBLIC_ORIGIN + path) return reply(404);
  if (request.method !== "GET") return reply(405);
  const bearer = /^Bearer (\S+)$/.exec(request.headers.get("Authorization") || "");
  const grant = await unseal(env, bearer?.[1], audience);
  if (grant?.digest !== digest) return reply(401);
  const object = await env.AVATAR_CACHE.get("weights/" + digest + "/0");
  return object ? reply(200, object.body) : reply(404);
}
