// The API credit is a fixed monthly bucket ($40), while study time is not:
// three hours a day plus full weekends would drain it in the first week if
// every minute were bought. So the paid voice session gets a daily cap in
// server time, counted whether or not the record switch is on. This is a
// budget guard, not a study record: it stores seconds and counts per day,
// never content, and expires on its own.

const KEY = "usage:v1:";
const TTL = 40 * 24 * 60 * 60;
export const DEFAULT_DAILY_MINUTES = 30;
export const DEFAULT_WRITING_MAX = 5;

// The learner's day, not UTC's: a session after midnight Seoul time belongs
// to the new day's budget.
export function seoulDate(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(now));
}

export function capSeconds(env) {
  const minutes = Number(env?.API_DAILY_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_DAILY_MINUTES) * 60;
}

export function writingMax(env) {
  const max = Number(env?.WRITING_DAILY_MAX);
  return Number.isFinite(max) && max > 0 ? Math.floor(max) : DEFAULT_WRITING_MAX;
}

const clean = value => ({
  voiceSeconds: Number.isSafeInteger(value?.voiceSeconds) && value.voiceSeconds > 0
    ? value.voiceSeconds : 0,
  writing: Number.isSafeInteger(value?.writing) && value.writing > 0 ? value.writing : 0,
});

export async function loadUsage(env, now = Date.now()) {
  const date = seoulDate(now);
  let stored;
  if (env?.KV?.get) {
    try { stored = JSON.parse(await env.KV.get(KEY + date)); } catch { stored = undefined; }
  }
  return { date, ...clean(stored), capSeconds: capSeconds(env), writingMax: writingMax(env) };
}

async function save(env, date, usage) {
  if (!env?.KV?.put) return;
  try {
    await env.KV.put(KEY + date, JSON.stringify(clean(usage)), { expirationTtl: TTL });
  } catch { /* A budget counter must never fail a lesson. */ }
}

export async function addVoiceSeconds(env, seconds, now = Date.now()) {
  if (!(seconds > 0)) return loadUsage(env, now);
  const usage = await loadUsage(env, now);
  usage.voiceSeconds += Math.ceil(seconds);
  await save(env, usage.date, usage);
  return usage;
}

export async function addWriting(env, now = Date.now()) {
  const usage = await loadUsage(env, now);
  usage.writing += 1;
  await save(env, usage.date, usage);
  return usage;
}

export function remainingSeconds(usage) {
  return Math.max(0, usage.capSeconds - usage.voiceSeconds);
}
