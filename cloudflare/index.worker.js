import { handleAuth, readSession } from "./src/auth.js";
import { googleLink, readLink } from "./src/link.js";
import { cacheRequest } from "./src/cache.js";
import { Lesson, ROOM } from "./src/lesson.js";
export { Lesson };

const json = (data, status = 200) => Response.json(data, {
  status, headers: { "cache-control": "no-store" },
});

// Everything the practice page may put on a socket URL, and nothing else. Exported
// because the page builds these keys by hand: a key added there and forgotten here
// closes every lesson, which is exactly what happened once.
export const LIVE_PARAMS = ["provider", "gpu", "continuous", "room", "resume", "level", "memory"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/healthz") {
      console.log({ event: "worker.health" });
      return json({ ok: true });
    }
    // The practice page is served without a session, so a crawler can reach it
    // even though the lessons cannot start without an account.
    if (path === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /\n",
        { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=86400" } });
    }
    if (url.origin !== env.PUBLIC_ORIGIN) return json({ error: "invalid_origin" }, 403);
    if (path.startsWith("/api/cache/")) return cacheRequest(request, env);
    const stop = path === "/api/live/stop";
    if ((path === "/api/live" || stop) && request.headers.get("Origin") !== env.PUBLIC_ORIGIN) {
      return json({ error: "invalid_origin" }, 403);
    }
    if (path.startsWith("/auth/")) {
      const response = await handleAuth(request, env, url);
      if (response && path === "/auth/logout") {
        for (const name of ["__Host-camille_colab", "__Host-camille_colab_flow"]) {
          response.headers.append("Set-Cookie", name + "=; Secure; HttpOnly; SameSite=Lax; Max-Age=0; Path=/");
        }
      }
      if (response) return response;
    }
    if (path === "/" || path === "/practice") return Response.redirect(url.origin + "/practice/", 302);
    if (path.startsWith("/practice/")) {
      const asset = await env.ASSETS.fetch(request);
      const headers = new Headers(asset.headers);
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Permissions-Policy", "microphone=(self), camera=(self)");
      // These are photographs of one face plus the layers that move it; they change
      // when the avatar does, never in between. studio-lite is the first frame a
      // returning learner sees, so it is the one worth caching hardest.
      if (asset.ok && ["/practice/studio-lite.webp", "/practice/studio.webp", "/practice/expression.webp", "/practice/articulation.webp", "/practice/hand.webp"].includes(path)) {
        headers.set("Cache-Control", "public, max-age=86400");
      } else {
        headers.set("Cache-Control", "no-cache");
      }
      headers.set("Content-Security-Policy", "default-src 'self'; connect-src 'self' blob: " +
        url.origin.replace(/^http/, "ws") + "; img-src 'self' data: blob:; media-src 'self' blob:; " +
        "frame-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
      return new Response(asset.body, { status: asset.status, headers });
    }

    const session = await readSession(env, request);
    if (!session?.sub) return json({ error: "sign_in" }, 401);
    const owner = env.OWNER_SUB ? session.sub === env.OWNER_SUB :
      !!env.OWNER_EMAIL && session.emailVerified === true && session.email === env.OWNER_EMAIL;
    if (path === "/api/options" && !owner) {
      return json({ owner, ownerConfigured: !!(env.OWNER_SUB || env.OWNER_EMAIL), subject: session.sub });
    }
    if (!owner) return json({ error: "owner_only" }, 403);
    if (path.startsWith("/colab/")) return googleLink(request, env, session);

    const headers = { "x-lesson-sub": session.sub };
    const forward = async (action, extra) => {
      const internal = new Request(url, { method: request.method, headers: { ...headers, ...extra } });
      const response = await env.LESSON.getByName("owner").fetch(internal);
      console.log({ event: "worker." + action, status: response.status });
      return response;
    };
    if (path === "/api/diagnostics") {
      if (request.method !== "GET") return json({ error: "get_required" }, 405);
      url.search = "";
      return forward("diagnostics");
    }
    const params = url.searchParams;
    const room = params.get("room");
    const validRoom = ROOM.test(room) && params.getAll("room").length === 1;
    if (stop) {
      if (request.method !== "POST") return json({ error: "post_required" }, 405);
      if (!validRoom || params.size !== 1) return json({ error: "invalid_room" }, 400);
      return forward("stop");
    }
    if (path !== "/api/options" && path !== "/api/live") return json({ error: "not_found" }, 404);
    const colab = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_OWNER_EMAIL);
    const link = colab && await readLink(request, env, session);
    const linked = Boolean(link && link.expires > Date.now() + 20 * 60000);
    const openai = !!env.OPENAI_API_KEY;
    const gemini = !!env.GEMINI_API_KEY;
    if (path === "/api/options") return json({ owner, openai, gemini, colab, linked, renewable: !!link?.refresh });
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "websocket_required" }, 426);
    }
    const provider = params.get("provider");
    const gpu = params.get("gpu");
    const resume = params.has("resume");
    // The page sends its level and its record choice on every socket, and the
    // Durable Object reads both, so they belong in LIVE_PARAMS: refusing an
    // unknown key is right, but refusing the page's own two would close the door
    // on every lesson. Both are still checked against their own values.
    if (!["gemini", "openai"].includes(provider) || !["0", "1"].includes(gpu) ||
        (resume && params.get("resume") !== "1") ||
        (params.has("level") && !["", "a1", "b1", "b2"].includes(params.get("level"))) ||
        (params.has("memory") && !["0", "1"].includes(params.get("memory"))) ||
        ((resume || room !== null) && (!validRoom || gpu !== "1" || params.get("continuous") !== "1")) ||
        [...params.keys()].some(k => !LIVE_PARAMS.includes(k) || params.getAll(k).length !== 1)) {
      return json({ error: "invalid_options" }, 400);
    }
    // Resume can only bind to an existing owner session. Only a new allocation needs the grant.
    if (gpu === "1" && !resume && !linked) return json({ error: "link_colab" }, 403);
    if (!(provider === "openai" ? openai : gemini)) return json({ error: "provider_unavailable" }, 503);
    const upgrade = { Upgrade: "websocket" };
    if (gpu === "1" && !resume) upgrade.Cookie = request.headers.get("Cookie");
    return forward(resume ? "resume" : "start", upgrade);
  },
};
