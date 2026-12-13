import { handleAuth, readSession } from "./src/auth.js";
import { googleLink, readLink } from "./src/link.js";
import { cacheRequest } from "./src/cache.js";
export { Lesson } from "./src/lesson.js";

const json = (data, status = 200) => Response.json(data, {
  status, headers: { "cache-control": "no-store" },
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/healthz") return json({ ok: true });
    if (url.origin !== env.PUBLIC_ORIGIN) return json({ error: "invalid_origin" }, 403);
    if (path.startsWith("/api/cache/")) return cacheRequest(request, env);
    if (path === "/api/live" && request.headers.get("Origin") !== env.PUBLIC_ORIGIN) {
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
      if (asset.ok && ["/practice/camille.webp", "/practice/expression.webp"].includes(path)) {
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

    const colab = Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_OWNER_EMAIL);
    const link = colab && await readLink(request, env, session);
    const linked = Boolean(link && link.expires > Date.now() + 20 * 60000);
    const openai = !!env.OPENAI_API_KEY;
    const gemini = !!env.GEMINI_API_KEY;
    if (path === "/api/options") return json({ owner, openai, gemini, colab, linked, renewable: !!link?.refresh });
    if (path !== "/api/live") return json({ error: "not_found" }, 404);
    if (request.method !== "GET" || request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "websocket_required" }, 426);
    }
    const provider = url.searchParams.get("provider");
    const gpu = url.searchParams.get("gpu");
    if (!["gemini", "openai"].includes(provider) || !["0", "1"].includes(gpu)) {
      return json({ error: "invalid_options" }, 400);
    }
    if (gpu === "1" && !linked) return json({ error: "link_colab" }, 403);
    if (!(provider === "openai" ? openai : gemini)) return json({ error: "provider_unavailable" }, 503);
    const internal = new Request(request);
    internal.headers.set("x-lesson-sub", session.sub);
    return env.LESSON.getByName("owner").fetch(internal);
  },
};
