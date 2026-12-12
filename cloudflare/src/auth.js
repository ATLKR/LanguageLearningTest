/**
 * Better Auth 세션 게이트.
 *
 * 이 Worker 는 자체 로그인을 갖지 않습니다. 들어온 Cookie 를 Better Auth 의
 * 세션 엔드포인트로 그대로 넘겨 확인하고, 세션이 없으면 401 을 돌려줍니다.
 *
 * 필요한 환경변수
 *   BETTER_AUTH_URL   예: https://auth.allenlabs.org
 *   BETTER_AUTH_PATH  기본 /api/auth/get-session
 *
 * 세션 확인은 요청마다 한 번 발생합니다. 우리 앱은 턴당 요청이 1~2개라
 * 캐시 없이도 부담이 없습니다.
 */

const DEFAULT_PATH = "/api/auth/get-session";

export async function requireSession(request, env) {
  if (!env.BETTER_AUTH_URL) {
    return { ok: false, status: 500, reason: "BETTER_AUTH_URL 이 설정되지 않았습니다" };
  }

  const cookie = request.headers.get("cookie");
  if (!cookie) {
    return { ok: false, status: 401, reason: "쿠키 없음" };
  }

  const base = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const path = env.BETTER_AUTH_PATH || DEFAULT_PATH;

  try {
    const res = await fetch(`${base}${path}`, {
      method: "GET",
      headers: { cookie, accept: "application/json" },
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      return { ok: false, status: 401, reason: `auth ${res.status}` };
    }
    const body = await res.json().catch(() => null);
    // Better Auth 는 {session, user} 를 그대로 주기도 하고 {data:{...}} 로 감싸기도 합니다.
    const session = body?.session ?? body?.data?.session ?? null;
    const user = body?.user ?? body?.data?.user ?? null;
    if (!session) {
      return { ok: false, status: 401, reason: "세션 없음" };
    }
    return { ok: true, user };
  } catch (err) {
    return { ok: false, status: 503, reason: `auth 연결 실패: ${String(err)}` };
  }
}

export function signInUrl(env, requestUrl) {
  if (!env.BETTER_AUTH_URL) return "/";
  const base = env.BETTER_AUTH_URL.replace(/\/$/, "");
  const back = encodeURIComponent(requestUrl);
  return `${base}/sign-in?redirectTo=${back}&callbackURL=${back}`;
}

export function wantsHtml(request) {
  const accept = request.headers.get("accept") || "";
  return accept.includes("text/html");
}
