import { talk } from "./talk.js";

export class Lesson {
  constructor(ctx, env) {
    this.env = env;
  }

  async fetch(request) {
    if (this.busy) return new Response("Session active", { status: 409 });
    const [phone, client] = Object.values(new WebSocketPair());
    client.binaryType = "arraybuffer";
    client.accept();
    this.busy = true;
    let cleanup, closed = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      cleanup?.();
      this.busy = false;
      if (client.readyState === 1) client.close(1000);
    };
    client.addEventListener("close", finish);
    client.addEventListener("error", finish);
    const provider = new URL(request.url).searchParams.get("provider");
    cleanup = await talk(client, this.env, provider, finish);
    if (closed) cleanup();
    return new Response(null, { status: 101, webSocket: phone });
  }
}
