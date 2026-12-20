const API = "https://colaboratory.googleapis.com";
const VERSION = "2026.07";
const ALLOCATION_MS = 150000;
const CREATED_NAME = /^runtimes\/camille-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const OPERATION = /^operations(?:\/[A-Za-z0-9_-][A-Za-z0-9._~:+-]*)+$/;

async function api(stage, token, path, { method = "GET", body, deadline = Infinity, beforeDelete = false } = {}) {
  if (typeof token !== "string" || !token || /\s/.test(token)) throw new Error("Google 연결을 확인하세요.");
  const started = Date.now();
  const timeout = Math.min(15000, deadline - started);
  if (timeout <= 0) throw new Error("Colab 할당 확인 시간이 초과됐습니다.");
  const record = status => {
    const now = Date.now();
    console.log({ event: "colab.http", stage, status, durationMs: now - started,
      ...(Number.isFinite(deadline) && { elapsedMs: now + ALLOCATION_MS - deadline }) });
  };
  const res = await fetch(API + path, {
    method, redirect: "manual", signal: AbortSignal.timeout(timeout),
    headers: {
      Authorization: "Bearer " + token,
      ...(body && { "Content-Type": "application/json" }),
    },
    body: JSON.stringify(body),
  }).catch(() => {
    record(0);
    throw new Error("Colab 요청 결과가 확인되지 않았습니다.");
  });
  const json = /^application\/json(?:\s*;\s*charset="?utf-8"?)?$/i.test(res.headers.get("content-type") || "");
  const data = json && await res.json().catch(() => null);
  record(res.status);
  if (!res.ok) {
    const failure = new Error(`Colab 요청 실패 (HTTP ${res.status})`);
    const code = data?.error?.code === res.status && data.error.status;
    if (method === "GET" && res.status === 404 && code === "NOT_FOUND" && path.startsWith("/v1beta/runtimes/")) return null;
    if (method === "POST" && ["400:INVALID_ARGUMENT", "400:FAILED_PRECONDITION", "401:UNAUTHENTICATED",
      "403:PERMISSION_DENIED", "409:ALREADY_EXISTS", "429:RESOURCE_EXHAUSTED"].includes(res.status + ":" + code)) {
      failure.notCreated = true;
    }
    // AIP-194: only retry UNAVAILABLE reads, never replay a DELETE after an uncertain outcome.
    if (beforeDelete && method === "GET" && res.status === 503 && code === "UNAVAILABLE" &&
        Number(res.headers.get("Retry-After")) <= 60 && !data.error.details?.length) failure.retryable = true;
    throw failure;
  }
  if (!data) throw new Error("Colab 응답을 읽지 못했습니다.");
  if (typeof data !== "object" || Array.isArray(data) ||
      (data.error && !path.startsWith("/v1/operations/") && method !== "POST")) {
    throw new Error("Colab 응답 형식이 올바르지 않습니다.");
  }
  return data;
}

function checkOperation(result, op, name) {
  if (typeof op !== "string" || !OPERATION.test(op) || result.name !== op ||
      (result.done !== undefined && typeof result.done !== "boolean")) {
    throw new Error("Colab 생성 작업을 확인하지 못했습니다.");
  }
  if (!result.done && !("response" in result) && !("error" in result)) return;
  if (result.done && !("response" in result) && Number.isInteger(result.error?.code) &&
      result.error.code > 0 && result.error.code <= 16) {
    return result.error.code;
  }
  if (!result.done || "error" in result || result.response?.name !== name) {
    throw new Error("Colab 생성 결과가 요청한 런타임과 일치하지 않습니다.");
  }
}

function matches(spec, gpu) {
  return spec?.variant === "VARIANT_GPU" && spec.shape === "SHAPE_STANDARD" &&
    typeof spec.accelerator === "string" && spec.accelerator === gpu;
}

function checkRuntime(runtime, name, gpu) {
  if (runtime?.name !== name || (runtime.version !== undefined && runtime.version !== VERSION) ||
      !matches(runtime.runtimeSpec, gpu)) {
    throw new Error("Colab 런타임 정보를 확인하지 못했습니다.");
  }
}

export async function launch(token, gpu = "T4", save, status, isClosed) {
  const deadline = Date.now() + ALLOCATION_MS;
  status("Colab 구독과 GPU 이용 가능 여부 확인 중");
  const [sub, list] = await Promise.all([
    api("subscription", token, "/v1beta/subscription", { deadline }),
    api("specs", token, "/v1beta/runtimespecs", { deadline }),
  ]);
  if (sub.name !== "subscription" || !["SUBSCRIPTION_TIER_PRO", "SUBSCRIPTION_TIER_PRO_PLUS"].includes(sub.tier)) {
    throw new Error("Colab 유료 구독 혜택을 확인할 수 없습니다.");
  }
  if (!Array.isArray(list.runtimeSpecs) ||
      !list.runtimeSpecs.some(s => s?.eligible === true && matches(s.key, gpu))) {
    throw new Error("선택한 표준 GPU를 이 계정에서 사용할 수 없습니다.");
  }
  const requestId = crypto.randomUUID();
  const runtimeId = "camille-" + requestId;
  const name = "runtimes/" + runtimeId;
  status("Colab GPU 할당 요청 중");
  if (isClosed()) throw new Error("세션이 종료됐습니다.");
  await save({ name, requestId, gpu, pending: true });
  if (isClosed() || Date.now() >= deadline) {
    await save(null);
    throw new Error("세션이 종료됐습니다.");
  }
  let result;
  try {
    result = await api("create", token, `/v1beta/runtimes?requestId=${requestId}&runtimeId=${runtimeId}`, {
      method: "POST", deadline,
      body: { runtimeSpec: { variant: "VARIANT_GPU", shape: "SHAPE_STANDARD", accelerator: gpu }, version: VERSION },
    });
  } catch (error) {
    if (error.notCreated) await save(null);
    throw error;
  }
  const op = result.name;
  for (let i = 0; ; i++) {
    const failure = checkOperation(result, op, name);
    if (failure) {
      await save(null);
      throw new Error(`Colab GPU 할당 실패 (코드 ${failure})`);
    }
    if (!i) await save({ name, op, gpu });
    if (result.done) break;
    if (isClosed()) throw new Error("세션이 종료됐습니다.");
    const delay = i < 10 ? 1000 : 2500;
    if (i >= 79 || Date.now() + delay >= deadline) throw new Error("Colab 할당 확인 시간이 초과됐습니다.");
    status(`Colab GPU 할당 대기 중 · ${Math.floor((Date.now() + ALLOCATION_MS - deadline)/1000)}초`);
    await new Promise(resolve => setTimeout(resolve, delay));
    if (isClosed()) throw new Error("세션이 종료됐습니다.");
    result = await api("poll", token, "/v1/" + op, { deadline });
  }
  checkRuntime(result.response, name, gpu);
  await save({ name, owned: true, gpu });
  if (isClosed()) throw new Error("세션이 종료됐습니다.");
  const runtime = await api("connect", token, "/v1beta/" + name, { deadline });
  checkRuntime(runtime, name, gpu);
  if (!runtime.version && !result.response.version) throw new Error("Colab 이미지 버전을 확인하지 못했습니다.");
  const info = runtime.connectionInfo;
  if (typeof info?.url !== "string" ||
      typeof info.token !== "string" || !info.token || /\s/.test(info.token) ||
      typeof info.expireTime !== "string" || !(Date.parse(info.expireTime) > Date.now())) {
    throw new Error("Colab 런타임 연결 정보를 확인하지 못했습니다.");
  }
  let url;
  try { url = new URL(info.url); }
  catch { throw new Error("Colab 런타임 주소를 확인하지 못했습니다."); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Colab 런타임 주소를 확인하지 못했습니다.");
  }
  return { url: info.url, token: info.token, expireTime: info.expireTime };
}

// Only pass the server-side receipt persisted by launch, never browser input.
export async function release(token, receipt) {
  const { name, op, owned, gpu, pending } = receipt || {};
  if (typeof name !== "string" || !CREATED_NAME.test(name) || typeof gpu !== "string" || !gpu || pending !== undefined) {
    throw new Error("Colab 생성 기록이 없습니다.");
  }
  if (op !== undefined) {
    if (owned !== undefined || typeof op !== "string" || !OPERATION.test(op)) throw new Error("Colab 생성 작업이 올바르지 않습니다.");
    const result = await api("recover", token, "/v1/" + op, { beforeDelete: true });
    if (checkOperation(result, op, name)) return;
    if (!result.done) throw Object.assign(new Error("Colab 할당이 진행 중입니다. 종료가 보류됐습니다."), { retryable: true });
    checkRuntime(result.response, name, gpu);
  } else if (owned !== true) throw new Error("Colab 생성 완료 기록이 없습니다.");

  const path = "/v1beta/" + name;
  const runtime = await api("inspect", token, path, { beforeDelete: true });
  if (!runtime) return;
  checkRuntime(runtime, name, gpu);
  const result = await api("delete", token, path, { method: "DELETE" });
  const after = await api("verify", token, path);
  if (Object.keys(result).length || after !== null) {
    throw new Error("Colab GPU 종료를 확인하지 못했습니다.");
  }
}
