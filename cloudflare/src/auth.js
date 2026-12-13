/**
 * allenlabs SSO (Better Auth / OAuth 2.1 + PKCE) 클라이언트.
 *
 * ATLKR/memory-server-worker 의 saas/src/auth.ts 와 같은 패턴입니다.
 *   - authorization code + PKCE(S256), 클라이언트 시크릿 없음
 *   - __Host- 쿠키 (flow / session)
 *   - 프로바이더는 ID 토큰을 주지 않고 **액세스 토큰**을 줍니다.
 *     JWKS 로 서명 검증하고 token_use === 'access' 를 직접 확인합니다.
 *   - state 와 브라우저 바인딩을 모두 보관해 CSRF 를 막습니다.
 *
 * 원본과 다른 점 하나: 그쪽은 D1 에 flow 를 저장하지만 여기서는 KV 를 씁니다.
 * 세션은 KV 조회 없이 HMAC 서명 쿠키로 처리해 요청마다 왕복을 없앴습니다.
 *
 * 환경변수
 *   AUTH_ISSUER     https://auth-api.allen.company
 *   SSO_CLIENT_ID   auth 서비스에 등록한 클라이언트 ID
 *   PUBLIC_ORIGIN   https://learning.allenlabs.org
 *   SESSION_SECRET  쿠키 서명 키 (32바이트 이상)
 *   AUTH_SCOPES     기본 "openid profile email offline_access"
 */

import { createRemoteJWKSet, jwtVerify } from "jose";

export const SESSION_COOKIE = "__Host-camille_session";
export const FLOW_COOKIE = "__Host-camille_flow";

const FLOW_TTL_MS = 600_000;
const TOKEN_MAX_LIFETIME = 7 * 24 * 60 * 60;
const SESSION_TTL_S = 60 * 60 * 12;

const encoder = new TextEncoder();

function b64url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function b64urlDecode(text) {
  const pad = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(pad + "=".repeat((4 - (pad.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function randomToken() {
  return b64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function sha256(text) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

export function readAuth(env, requestUrl) {
  const issuer = (env.AUTH_ISSUER || "").replace(/\/$/, "");
  const origin = (env.PUBLIC_ORIGIN || new URL(requestUrl).origin).replace(/\/$/, "");
  return {
    issuer,
    origin,
    clientId: env.SSO_CLIENT_ID || "",
    authorizationEndpoint: `${issuer}/oauth/authorize`,
    tokenEndpoint: `${issuer}/oauth/token`,
    jwksUri: `${issuer}/.well-known/jwks.json`,
    scopes: env.AUTH_SCOPES || "openid profile email offline_access",
    configured: Boolean(issuer && env.SSO_CLIENT_ID && env.SESSION_SECRET),
  };
}

// ---------------------------------------------------------------- 세션 쿠키
async function hmac(env, data) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(data))));
}

async function issueSession(env, principal) {
  const body = b64url(
    encoder.encode(
      JSON.stringify({
        sub: principal.subject,
        email: principal.email || "",
        emailVerified: principal.emailVerified === true,
        name: principal.name || "",
        exp: Math.floor(Date.now() / 1000) + SESSION_TTL_S,
      })
    )
  );
  const sig = await hmac(env, body);
  return `${body}.${sig}`;
}

export async function readSession(env, request) {
  if (!env.SESSION_SECRET) return null;
  const raw = parseCookies(request.headers.get("cookie"))[SESSION_COOKIE];
  if (!raw) return null;
  const idx = raw.lastIndexOf(".");
  if (idx < 1) return null;
  const body = raw.slice(0, idx);
  const sig = raw.slice(idx + 1);

  const expected = await hmac(env, body);
  if (sig.length !== expected.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;

  try {
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(body)));
    if (!payload.exp || payload.exp * 1000 <= Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const i = part.indexOf("=");
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

function cookie(name, value, maxAge) {
  const base = `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax`;
  return maxAge === 0 ? `${base}; Max-Age=0` : `${base}; Max-Age=${maxAge}`;
}

// ---------------------------------------------------------------- 토큰 검증
let jwksCache = null;

async function verifyAccessToken(settings, token) {
  if (!jwksCache || jwksCache.uri !== settings.jwksUri) {
    jwksCache = { uri: settings.jwksUri, set: createRemoteJWKSet(new URL(settings.jwksUri)) };
  }
  // `aud` is the protected resource, not the client: the auth server mints
  // these with `aud: resource` (oauth-tokens.ts mintResourceAccessToken), and
  // the resource we request is our own origin.
  const { payload } = await jwtVerify(token, jwksCache.set, {
    issuer: settings.issuer,
    audience: settings.origin,
    algorithms: ["RS256"],
    maxTokenAge: 900,
  });

  const now = Math.floor(Date.now() / 1000);
  if (payload.token_use !== "access" || payload.client_id !== settings.clientId) throw new Error("wrong token");
  const iat = payload.iat;
  const exp = payload.exp;
  if (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp)) throw new Error("bad iat/exp");
  if (exp <= iat || exp - iat > TOKEN_MAX_LIFETIME || exp <= now) throw new Error("bad lifetime");

  return {
    subject: String(payload.sub || ""),
    email: payload.email ? String(payload.email) : "",
    emailVerified: payload.emailVerified === true,
    name: payload.name ? String(payload.name) : "",
  };
}

// ---------------------------------------------------------------- 라우트
export async function handleAuth(request, env, url) {
  const settings = readAuth(env, url.toString());
  if (!settings.configured) {
    return json({ error: "인증이 설정되지 않았습니다" }, 503);
  }

  if (url.pathname === "/auth/login") {
    const state = randomToken();
    const verifier = randomToken();
    const challenge = b64url(await sha256(verifier));
    const redirectUri = `${settings.origin}/auth/callback`;

    await env.KV.put(
      `flow:${b64url(await sha256(state))}`,
      JSON.stringify({ verifier, redirectUri, exp: Date.now() + FLOW_TTL_MS }),
      { expirationTtl: FLOW_TTL_MS / 1000 }
    );

    const target = new URL(settings.authorizationEndpoint);
    target.searchParams.set("response_type", "code");
    target.searchParams.set("client_id", settings.clientId);
    target.searchParams.set("redirect_uri", redirectUri);
    target.searchParams.set("scope", settings.scopes);
    target.searchParams.set("state", state);
    target.searchParams.set("code_challenge", challenge);
    target.searchParams.set("code_challenge_method", "S256");
    // RFC 8707: name the protected resource, or authorize returns invalid_target.
    target.searchParams.set("resource", settings.origin);

    return new Response(null, {
      status: 302,
      headers: { location: target.toString(), "set-cookie": cookie(FLOW_COOKIE, state, 600) },
    });
  }

  if (url.pathname === "/auth/callback") {
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    const browserState = parseCookies(request.headers.get("cookie"))[FLOW_COOKIE] || "";

    if (!code || !state || state !== browserState) {
      return json({ error: "AUTH_CALLBACK_VALIDATION" }, 400, { "set-cookie": cookie(FLOW_COOKIE, "", 0) });
    }

    const key = `flow:${b64url(await sha256(state))}`;
    const stored = await env.KV.get(key);
    await env.KV.delete(key);
    if (!stored) return json({ error: "AUTH_FLOW_CLAIM" }, 400);

    let flow;
    try {
      flow = JSON.parse(stored);
    } catch {
      return json({ error: "AUTH_FLOW_CLAIM" }, 400);
    }
    if (flow.exp < Date.now()) return json({ error: "AUTH_FLOW_EXPIRED" }, 400);

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri,
      client_id: settings.clientId,
      code_verifier: flow.verifier,
      resource: settings.origin,
    });

    let tokenRes;
    try {
      tokenRes = await fetch(settings.tokenEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: form,
        signal: AbortSignal.timeout(8000),
      });
    } catch {
      return json({ error: "AUTH_TOKEN_EXCHANGE" }, 502);
    }
    if (!tokenRes.ok) return json({ error: `AUTH_TOKEN_EXCHANGE_${tokenRes.status}` }, 502);

    let tokens;
    try {
      tokens = await tokenRes.json();
    } catch {
      return json({ error: "AUTH_TOKEN_RESPONSE" }, 502);
    }
    if (!tokens?.access_token) return json({ error: "AUTH_TOKEN_RESPONSE" }, 502);

    let principal;
    try {
      principal = await verifyAccessToken(settings, tokens.access_token);
    } catch {
      return json({ error: "AUTH_TOKEN_VERIFICATION" }, 401);
    }

    const session = await issueSession(env, principal);
    return new Response(null, {
      status: 302,
      headers: {
        location: "/",
        "set-cookie": cookie(SESSION_COOKIE, session, SESSION_TTL_S),
      },
    });
  }

  if (url.pathname === "/auth/logout") {
    return new Response(null, {
      status: 302,
      headers: { location: "/", "set-cookie": cookie(SESSION_COOKIE, "", 0) },
    });
  }

  return null;
}

function json(payload, status, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}
