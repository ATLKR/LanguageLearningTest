// workerd keeps the request signal attached to the upgraded WebSocket.
export async function upgrade(url, auth, timeout) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await fetch(url, {
      headers: { ...auth, Upgrade: "websocket" }, redirect: "manual", signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}
