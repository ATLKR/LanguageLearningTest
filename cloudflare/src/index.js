/**
 * Camille — Cloudflare Worker 프론트도어 + 세션 기동 방아쇠
 *
 * 사용자 경험
 *   폰으로 주소를 열면 → 세션이 없으면 "깨우는 중" 화면이 뜨고 자동 새로고침
 *   → 약 2분 뒤 얼굴이 나온다.
 *
 * 왜 이렇게 하는가
 *   Colab CLI 소스를 읽어보면 런타임 할당은 REST 지만, 코드 실행은 Jupyter
 *   커널 웹소켓입니다(client.py `_execute_streaming`). Worker 가 그 프로토콜을
 *   구현하는 것은 유지보수 불가이므로, Worker 는 GitHub Actions 만 깨우고
 *   Actions 가 공식 `colab run` 을 실행합니다.
 *
 * 필요한 바인딩
 *   KV                                  세션 URL / 기동 상태
 *   ADMIN_TOKEN                         Colab 이 자기 URL 을 등록할 때
 *   APP_PASSWORD                        브라우저 로그인 (선택)
 *   COOKIE_SALT                         쿠키 해시 솔트 (선택)
 *   WAKE_URL                            GitHub repository_dispatch 엔드포인트
 *   WAKE_TOKEN                          GitHub PAT (Actions:write)
 *   WAKE_COOLDOWN                       재기동 최소 간격 초, 기본 300
 */

import { requireSession, signInUrl, wantsHtml } from "./auth.js";

const COOKIE = "ft_auth";
async function sha256hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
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

const ESCAPES = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function page(title, inner, status = 200, extraHead = "") {
  const body = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
${extraHead}
<title>${escapeHtml(title)}</title>
<style>
*{box-sizing:border-box}*{transition:none!important;animation:none!important}
body{background:#14161a;color:#e6e8ea;font-family:"Segoe UI","Malgun Gothic",system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:16px}
.card{background:#1b1e24;border:1px solid #2a2f37;border-radius:10px;padding:24px;max-width:440px;width:100%}
h1{font-size:18px;margin:0 0 12px;font-weight:600}
p{color:#8b929c;line-height:1.65;font-size:14px;margin:0 0 10px}
input{width:100%;padding:12px;background:#14161a;border:1px solid #2a2f37;border-radius:8px;color:#e6e8ea;font-size:16px;margin-bottom:10px}
button{width:100%;padding:12px;background:#35544f;border:1px solid #4a7f7a;border-radius:8px;color:#e6e8ea;font-size:16px;cursor:pointer}
code{background:#14161a;padding:2px 5px;border-radius:4px;font-size:13px}
a{color:#7fb0a9}
.bar{height:3px;background:#2a2f37;border-radius:2px;overflow:hidden;margin:14px 0 0}
.bar>i{display:block;height:100%;width:30%;background:#4a7f7a}
</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1>${inner}</div></body></html>`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

function loginForm(message) {
  return `${message ? `<p>${escapeHtml(message)}</p>` : ""}
<form method="POST" action="/login">
  <input type="password" name="password" placeholder="비밀번호" autofocus autocomplete="current-password" />
  <button type="submit">들어가기</button>
</form>`;
}

const HOP_BY_HOP = [
  "host", "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
  "te", "trailer", "transfer-encoding", "upgrade",
];

function forwardHeaders(request) {
  const headers = new Headers(request.headers);
  for (const h of HOP_BY_HOP) headers.delete(h);
  for (const key of [...headers.keys()]) {
    if (key.startsWith("cf-") || key.startsWith("x-forwarded-")) headers.delete(key);
  }
  return headers;
}

async function probe(backend) {
  if (!backend) return false;
  try {
    const res = await fetch(`${backend}/api/status`, { signal: AbortSignal.timeout(4000) });
    return res.ok;
  } catch {
    return false;
  }
}

/** 세션을 깨웁니다.
 *
 *  1순위: Cloudflare Container (Lite). 안에서 공식 `colab run` 을 돌립니다.
 *  2순위: GitHub Actions repository_dispatch (폴백).
 *
 * 쿨다운으로 중복 기동을 막습니다. 페이지는 6초마다 새로고침되므로 쿨다운이
 * 없으면 매번 새 런타임을 요청하게 됩니다.
 */
async function triggerWake(env) {
  const cooldown = Number(env.WAKE_COOLDOWN || 300) * 1000;
  const last = Number((await env.KV.get("wake_at")) || 0);
  if (Date.now() - last < cooldown) {
    return { triggered: false, reason: "쿨다운" };
  }
  await env.KV.put("wake_at", String(Date.now()));

  if (env.COLAB_RUNNER) {
    try {
      const stub = env.COLAB_RUNNER.get(env.COLAB_RUNNER.idFromName("camille"));
      const res = await stub.fetch("http://runner/_launch", { method: "POST" });
      return { triggered: res.ok, via: "container", status: res.status };
    } catch (err) {
      return { triggered: false, via: "container", error: String(err) };
    }
  }

  if (!env.WAKE_URL || !env.WAKE_TOKEN) {
    return { triggered: false, reason: "기동 수단 미설정" };
  }

  try {
    const res = await fetch(env.WAKE_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${env.WAKE_TOKEN}`,
        accept: "application/vnd.github+json",
        "content-type": "application/json",
        "user-agent": "camille-worker",
      },
      body: JSON.stringify({
        event_type: "wake-colab",
        client_payload: { requested_at: new Date().toISOString() },
      }),
    });
    return { triggered: res.ok, via: "actions", status: res.status };
  } catch (err) {
    return { triggered: false, via: "actions", error: String(err) };
  }
}

function wakingPage(status) {
  const head = `<meta http-equiv="refresh" content="6" />`;
  return page(
    "세션을 깨우는 중",
    `<p>GPU 런타임을 새로 띄우고 있습니다. 보통 <strong>1~2분</strong> 걸립니다.</p>
     <p>이 화면은 6초마다 자동으로 새로고침됩니다. 그대로 두세요.</p>
     <div class="bar"><i></i></div>
     <p style="margin-top:14px" id="s">상태: ${escapeHtml(status)}</p>`,
    200,
    head
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // ---- Colab 런타임이 받아갈 코드 번들 (관리자 토큰 필요) ----
    if (url.pathname === "/bundle.zip") {
      const token = request.headers.get("x-admin-token") || url.searchParams.get("token") || "";
      if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
        return new Response("forbidden", { status: 403 });
      }
      if (!env.ASSETS) return new Response("bundle 없음", { status: 404 });
      return env.ASSETS.fetch(request);
    }

    // ---- Colab 이 자기 터널 URL 을 등록 ----
    if (url.pathname === "/admin/backend") {
      if (request.method !== "POST") return new Response("POST only", { status: 405 });
      const token = request.headers.get("x-admin-token") || "";
      if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
        return new Response("forbidden", { status: 403 });
      }
      const body = await request.json().catch(() => null);
      if (!body || typeof body.url !== "string" || !/^https:\/\/[a-z0-9.-]+/i.test(body.url)) {
        return new Response("bad url", { status: 400 });
      }
      await env.KV.put("backend", body.url.replace(/\/$/, ""));
      await env.KV.put("backend_at", String(Date.now()));
      return Response.json({ ok: true, backend: body.url });
    }

    // ---- 상태 ----
    if (url.pathname === "/healthz") {
      const backend = await env.KV.get("backend");
      const at = await env.KV.get("backend_at");
      const wakeAt = await env.KV.get("wake_at");
      const alive = await probe(backend);
      return Response.json(
        {
          backend: backend || null,
          registered_at: at ? Number(at) : null,
          alive,
          last_wake: wakeAt ? Number(wakeAt) : null,
          wake_configured: Boolean(env.WAKE_URL && env.WAKE_TOKEN),
        },
        { headers: { "cache-control": "no-store" } }
      );
    }

    // ---- 수동 기동 (인증 필요) ----
    if (url.pathname === "/admin/wake" && request.method === "POST") {
      const token = request.headers.get("x-admin-token") || "";
      if (!env.ADMIN_TOKEN || token !== env.ADMIN_TOKEN) {
        return new Response("forbidden", { status: 403 });
      }
      await env.KV.put("wake_at", "0");
      return Response.json(await triggerWake(env));
    }

    // ---- 인증: Better Auth 세션이 1순위, 공유 비밀번호는 폴백 ----
    if (env.BETTER_AUTH_URL) {
      const gate = await requireSession(request, env);
      if (!gate.ok) {
        if (wantsHtml(request)) {
          const link = signInUrl(env, url.toString());
          return page(
            "로그인이 필요합니다",
            `<p>${escapeHtml(gate.reason)}</p>
             <p><a href="${escapeHtml(link)}">로그인하고 계속하기</a></p>`,
            401
          );
        }
        return new Response(JSON.stringify({ error: "unauthorized", reason: gate.reason }), {
          status: 401,
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        });
      }
    } else if (env.APP_PASSWORD) {
      const expected = await sha256hex(`${env.APP_PASSWORD}:${env.COOKIE_SALT || "v1"}`);

      if (url.pathname === "/login" && request.method === "POST") {
        const form = await request.formData();
        if (form.get("password") === env.APP_PASSWORD) {
          return new Response(null, {
            status: 303,
            headers: {
              location: "/",
              "set-cookie": `${COOKIE}=${expected}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
            },
          });
        }
        return page("Camille", loginForm("비밀번호가 틀렸습니다."), 401);
      }

      if (parseCookies(request.headers.get("cookie"))[COOKIE] !== expected) {
        return page("Camille — 프랑스어 회화", loginForm(""));
      }
    } else {
      // 인증이 하나도 설정되지 않았으면 fail-closed. 공개 주소에 무방비로 두지 않습니다.
      return new Response(
        JSON.stringify({
          error: "인증이 설정되지 않았습니다",
          hint: "BETTER_AUTH_URL 또는 APP_PASSWORD 를 넣으세요",
        }),
        { status: 403, headers: { "content-type": "application/json; charset=utf-8" } }
      );
    }

    // ---- 백엔드 확인. 없거나 죽었으면 기동을 걸고 대기 화면 ----
    const backend = await env.KV.get("backend");
    const alive = await probe(backend);
    if (!alive) {
      let status = "대기";
      if (backend) status = "등록된 세션이 응답하지 않습니다";
      if (env.WAKE_URL && env.WAKE_TOKEN) {
        const wake = await triggerWake(env);
        status = wake.triggered ? "GPU 런타임 요청을 보냈습니다" : `기동 요청: ${wake.reason || wake.status || "실패"}`;
      } else {
        status = "기동이 설정되지 않았습니다 (WAKE_URL / WAKE_TOKEN)";
      }
      return wakingPage(status);
    }

    // ---- 프록시 ----
    const target = `${backend}${url.pathname}${url.search}`;
    let upstream;
    try {
      upstream = await fetch(target, {
        method: request.method,
        headers: forwardHeaders(request),
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
        redirect: "manual",
      });
    } catch (err) {
      ctx.waitUntil(triggerWake(env));
      return wakingPage(`업스트림 연결 실패: ${err && err.message ? err.message : String(err)}`);
    }

    const headers = new Headers(upstream.headers);
    headers.set("cache-control", "no-store");
    const location = headers.get("location");
    if (location && location.startsWith(backend)) {
      headers.set("location", location.slice(backend.length) || "/");
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  },
};
