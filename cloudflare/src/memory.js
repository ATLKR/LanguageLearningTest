// A tutor that forgets every call cannot build on the last one. Keep only the
// recent text turns, bounded in count and length, and expire them quickly.
// One key per learner: the deployment serves every account that can sign in,
// and a shared key would open one lesson with another learner's sentences.
const KEY = "memory:v2:";
const LIMIT = 12;
const CHARS = 400;
const TTL = 14 * 24 * 60 * 60;

const valid = m => m && (m.role === "user" || m.role === "assistant") &&
  typeof m.content === "string" && m.content.trim();
const unique = list => list
  .filter(valid)
  .slice(-LIMIT)
  .map(({ role, content }) => ({ role, content: content.slice(0, CHARS) }));

export function packMemory(history) {
  return Array.isArray(history) ? unique(history) : [];
}

export function readMemory(text) {
  if (typeof text !== "string" || !text) return [];
  try { return packMemory(JSON.parse(text)); }
  catch { return []; }
}

// No subject means no memory: fail closed rather than read a shared key.
export function memoryKey(sub) {
  if (typeof sub !== "string") return "";
  const id = sub.trim().slice(0, 200);
  return id ? KEY + encodeURIComponent(id) : "";
}

export async function loadMemory(env, sub) {
  const key = memoryKey(sub);
  if (!key || !env?.KV?.get) return [];
  try { return readMemory(await env.KV.get(key)); }
  catch { return []; }
}

// Turning the record switch off must remove the server copy too, not just the
// local list: a learner who asked for no record should leave none behind.
export async function clearMemory(env, sub) {
  const key = memoryKey(sub);
  if (!key || !env?.KV?.delete) return;
  try { await env.KV.delete(key); } catch { /* Memory is a convenience. */ }
}

export async function saveMemory(env, sub, history) {
  const key = memoryKey(sub);
  if (!key || !env?.KV?.put) return;
  const packed = packMemory(history);
  if (!packed.length) return;
  try { await env.KV.put(key, JSON.stringify(packed), { expirationTtl: TTL }); }
  catch { /* Memory is a convenience: never fail a lesson over it. */ }
}
