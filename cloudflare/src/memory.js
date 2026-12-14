// A tutor that forgets every call cannot build on the last one. Keep only the
// recent text turns, bounded in count and length, and expire them quickly.
const KEY = "memory:v1";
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

export async function loadMemory(env) {
  if (!env?.KV?.get) return [];
  try { return readMemory(await env.KV.get(KEY)); }
  catch { return []; }
}

export async function saveMemory(env, history) {
  if (!env?.KV?.put) return;
  const packed = packMemory(history);
  if (!packed.length) return;
  try { await env.KV.put(KEY, JSON.stringify(packed), { expirationTtl: TTL }); }
  catch { /* Memory is a convenience: never fail a lesson over it. */ }
}
