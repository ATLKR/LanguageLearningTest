import { base64url, EncryptJWT, jwtDecrypt } from "jose";

const SCOPES = ["openid", "email", "https://www.googleapis.com/auth/colaboratory"];
const FLOW = "__Host-camille_colab_flow";
const LINK = "__Host-camille_colab";
// Server copy of the owner's grant for the whole app. A refresh grant does not
// expire on its own, so the copy lives a year and every renewal pushes it out.
const OWNER = "colab:owner";
const OWNER_TTL = 365 * 24 * 60 * 60;
const digest = async text =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

function key(env) {
  if (!env.SESSION_SECRET) throw Error("세션 설정이 필요합니다.");
  return digest("camille:colab:jwe:v1\0" + env.SESSION_SECRET);
}

// Separate audiences keep a cleanup receipt from being used as a login cookie.
export async function seal(env, data, expiresMs, audience = "receipt") {
  return new EncryptJWT({ data })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setAudience(audience)
    .setExpirationTime(Math.floor(expiresMs / 1000))
    .encrypt(await key(env));
}

export async function unseal(env, value, audience = "receipt") {
  if (!value) return null;
  try {
    const { payload } = await jwtDecrypt(value, await key(env), {
      audience, requiredClaims: ["exp"],
      keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
    });
    return payload.data;
  } catch {
    return null;
  }
}

function readCookie(request, name) {
  return request.headers.get("cookie")?.split(/;\s*/)
    .find(pair => pair.startsWith(name + "="))?.slice(name.length + 1);
}

function cookie(name, value, ttl) {
  return name + "=" + value + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" + ttl;
}

function approvedScopes(scope) {
  if (typeof scope !== "string") return false;
  const actual = new Set(scope.trim().split(/\s+/).map(value =>
    value === "https://www.googleapis.com/auth/userinfo.email" || value === "userinfo.email" ? "email" : value));
  return actual.size === SCOPES.length && SCOPES.every(value => actual.has(value));
}

export async function readLink(request, env, session) {
  const data = await unseal(env, readCookie(request, LINK), LINK);
  if (session?.sub && data?.sub === session.sub && data.expires > Date.now() &&
      env.GOOGLE_OWNER_EMAIL && data.email === env.GOOGLE_OWNER_EMAIL) {
    // Cookies from a previous online-only consent have no refresh grant.
    return { token: data.token, expires: data.expires, ...(data.refresh && { refresh: data.refresh }) };
  }
  return ownerLink(env, session);
}

const validToken = value => typeof value === "string" && /^\S+$/.test(value);

// A cookie dies with its browser, so a learner who linked on the laptop has no
// GPU on the phone. The same grant is kept for the one owner account in KV and
// handed to any session the app has signed in.
async function saveOwnerLink(env, link, email) {
  try {
    await env.KV?.put(OWNER, JSON.stringify({ email, ...link }), { expirationTtl: OWNER_TTL });
  } catch {}
}

async function ownerLink(env, session) {
  if (!session?.sub) return null;
  let saved = null;
  try { saved = await env.KV?.get(OWNER, "json"); } catch {}
  if (!saved || saved.email !== env.GOOGLE_OWNER_EMAIL || !validToken(saved.token)) return null;
  // Lesson start wants 20 minutes of life left; renew a little before that.
  if (saved.expires <= Date.now() + 25 * 60000 && validToken(saved.refresh)) {
    try {
      const next = await renewLink(env, saved.refresh);
      await saveOwnerLink(env, next, saved.email);
      return { token: next.token, expires: next.expires, refresh: next.refresh };
    } catch (error) {
      // A revoked grant fails the same way as a broken response, so only the
      // scope/credential answer clears the copy; a network blip keeps it.
      if (/권한이나 인증/.test(error?.message || "")) {
        try { await env.KV?.delete(OWNER); } catch {}
      }
    }
  }
  if (saved.expires <= Date.now()) return null;
  const { token, expires, refresh } = saved;
  return { token, expires, ...(refresh && { refresh }) };
}

async function exchange(env, grant) {
  const { GOOGLE_CLIENT_ID: client_id, GOOGLE_CLIENT_SECRET: client_secret } = env;
  if (!client_id || !client_secret) throw Error("Google 연결 설정이 필요합니다.");
  let result;
  try {
    const response = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({ client_id, client_secret, ...grant }),
    });
    if (response.status !== 200 || !/^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(
      response.headers.get("content-type") || "")) throw Error();
    result = await response.json();
  } catch {
    throw Error("Google 인증 응답을 확인할 수 없습니다.");
  }
  const refresh = result?.refresh_token === undefined ? grant.refresh_token : result.refresh_token;
  if (result?.token_type !== "Bearer" || "error" in result ||
      ((!grant.refresh_token || result.scope !== undefined) && !approvedScopes(result.scope)) ||
      !validToken(result.access_token) || !validToken(refresh) ||
      !Number.isSafeInteger(result.expires_in) || result.expires_in < 1) {
    throw Error("Google Colab 권한이나 인증 응답이 올바르지 않습니다.");
  }
  return { token: result.access_token, refresh, expires: Date.now() + Math.min(3600, result.expires_in) * 1000 };
}

// Only renew an owner-verified grant already held by the running lesson.
export async function renewLink(env, refresh) {
  if (!validToken(refresh)) throw Error("Google Colab에 다시 연결하세요.");
  return exchange(env, { grant_type: "refresh_token", refresh_token: refresh });
}

// The caller has already checked the SSO owner.
export async function googleLink(request, env, session) {
  const url = new URL(request.url);
  const headers = new Headers({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
  const fail = (status, text) => new Response(text, { status, headers });
  const redirect = location => {
    headers.set("Location", location);
    return new Response(null, { status: 303, headers });
  };
  if (request.method !== "GET") return fail(405, "GET 요청이 필요합니다.");
  if (!session?.sub || url.protocol !== "https:" || url.origin !== env.PUBLIC_ORIGIN) {
    return fail(403, "로그인 주소를 확인하세요.");
  }
  const email = env.GOOGLE_OWNER_EMAIL;
  if (!email || !env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.SESSION_SECRET) {
    return fail(503, "Google 연결 설정이 필요합니다.");
  }
  const client_id = env.GOOGLE_CLIENT_ID;
  const redirect_uri = url.origin + "/colab/callback";
  if (url.pathname === "/colab/login") {
    const state = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
    const verifier = base64url.encode(crypto.getRandomValues(new Uint8Array(32)));
    const flow = await seal(env, { state, verifier, email, sub: session.sub }, Date.now() + 600000, FLOW);
    headers.append("Set-Cookie", cookie(FLOW, flow, 600));
    const params = new URLSearchParams({
      client_id, redirect_uri, state, scope: SCOPES.join(" "), login_hint: email,
      response_type: "code", access_type: "offline", prompt: "consent",
      code_challenge_method: "S256", code_challenge: base64url.encode(await digest(verifier)),
    });
    return redirect("https://accounts.google.com/o/oauth2/v2/auth?" + params);
  }
  if (url.pathname !== "/colab/callback") return fail(404, "잘못된 주소입니다.");

  const flow = await unseal(env, readCookie(request, FLOW), FLOW);
  headers.append("Set-Cookie", cookie(FLOW, "", 0));
  const params = url.searchParams;
  if (!flow || flow.email !== email || flow.sub !== session.sub || params.get("state") !== flow.state) {
    return fail(400, "요청이 만료되었거나 로그인 정보가 다릅니다. 처음부터 다시 연결하세요.");
  }
  const code = params.get("code");
  if (params.has("error") || !code) return fail(403, "Google 연결을 승인하지 않았습니다.");
  let link;
  try {
    link = await exchange(env, {
      redirect_uri, code, grant_type: "authorization_code", code_verifier: flow.verifier,
    });
  } catch (error) {
    return fail(502, error.message);
  }
  try {
    const response = await fetch("https://openidconnect.googleapis.com/v1/userinfo", {
      headers: { Authorization: "Bearer " + link.token },
      redirect: "manual", signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) return fail(502, "Google 계정 확인 실패 (" + response.status + ")");
    const user = await response.json();
    if (user?.error || user?.email_verified !== true || user.email !== email) {
      return fail(403, "등록한 Google 계정으로만 연결할 수 있습니다.");
    }
  } catch {
    return fail(502, "Google 계정 정보를 확인할 수 없습니다.");
  }
  const ttl = Math.ceil((link.expires - Date.now()) / 1000);
  if (ttl < 1) return fail(502, "Google 인증이 만료됐습니다.");
  const linked = await seal(env, { sub: session.sub, email, ...link }, link.expires, LINK);
  if (linked.length > 3900) return fail(502, "인증 응답이 브라우저 저장 한도를 넘었습니다.");
  await saveOwnerLink(env, link, email);
  headers.append("Set-Cookie", cookie(LINK, linked, ttl));
  return redirect("/");
}
