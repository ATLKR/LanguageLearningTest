import { readLink, seal, unseal } from "./link.js";
import { launch, release } from "./runtime.js";
import { openRenderer } from "./kernel.js";
import { talk } from "./talk.js";

// One object for the personal tutor. Only a confirmed creation may be released.
export class Lesson {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
  }

  async fetch(request) {
    if (this.busy) return new Response("Session active", { status: 409 });
    const { searchParams } = new URL(request.url);
    const gpu = searchParams.get("gpu") === "1";
    const sub = request.headers.get("x-lesson-sub");
    if (gpu && !sub) return new Response("Owner required", { status: 403 });
    const [phone, client] = Object.values(new WebSocketPair());
    client.binaryType = "arraybuffer";
    client.accept();
    this.busy = true;
    let closed = false, renderer, cleanup, provision, sealed, finishing;
    const expires = Date.now() + 15 * 60000;
    const send = event => {
      if (!closed && client.readyState === 1) {
        try { client.send(JSON.stringify(event)); } catch { finish(); }
      }
    };
    const status = message => send({ type: "status", message });
    const finish = () => {
      if (closed) return finishing;
      closed = true;
      clearTimeout(deadline);
      finishing = (async () => {
        try {
          if (provision) {
            await provision.catch(() => {});
            if (sealed) await this.reclaim(sealed, expires);
          }
        } finally {
          if (this.abort?.finish === finish) this.abort = undefined;
          this.busy = false;
        }
      })();
      this.ctx.waitUntil(finishing);
      cleanup?.();
      renderer?.close();
      if (client.readyState === 1) client.close(1000);
      return finishing;
    };
    const deadline = setTimeout(finish, 15 * 60000);
    client.addEventListener("close", finish);
    client.addEventListener("error", finish);
    client.addEventListener("message", e => {
      if (typeof e.data === "string" && e.data === '{"type":"stop"}') finish();
    });

    this.ctx.waitUntil((async () => {
      try {
        if (gpu) {
          const link = await readLink(request, this.env, { sub });
          if (!link || link.expires < Date.now() + 20 * 60000) throw Error("Colab을 다시 연결하세요.");
          const previous = await this.storage.get("lease");
          if (previous) throw Error(previous.due ? "지난 GPU 종료를 확인하고 있어요."
            : "지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
          if (closed) return;
          const save = async receipt => {
            const next = receipt && await seal(this.env, { receipt, token: link.token }, link.expires);
            await this.storage.transaction(async tx => {
              const current = await tx.get("lease");
              if (sealed ? current?.sealed !== sealed || current.due !== expires : current !== undefined) {
                throw Error("지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
              }
              if (receipt === null) {
                await tx.delete("lease");
                await tx.deleteAlarm();
              } else {
                await tx.put("lease", { sealed: next, due: expires, attempts: 0 });
                if (!sealed) await tx.setAlarm(expires);
              }
            });
            sealed = next;
            this.abort = sealed ? { sealed, finish } : undefined;
          };
          provision = launch(link.token, this.env.COLAB_GPU, save, status, () => closed);
          const connection = await provision;
          if (closed) return;
          renderer = await openRenderer(connection, status);
          if (closed) return renderer.close();
        }
        status("음성 모델 연결 중");
        cleanup = await talk(client, this.env, searchParams.get("provider"), renderer, finish);
        if (closed) cleanup();
      } catch (error) {
        const message = error.message || "";
        send({ type: "error", message: /^(Colab|Google|선택한|지난 GPU|GPU |입 모양)/.test(message)
          ? message : "연습을 준비하지 못했어요. 연결과 설정을 확인하세요." });
        finish();
      }
    })());
    return new Response(null, { status: 101, webSocket: phone });
  }

  async reclaim(sealed, expectedDue) {
    // A crash during DELETE must leave a blocked receipt, never a replayable alarm.
    const claim = await this.storage.transaction(async tx => {
      const current = await tx.get("lease");
      if (!current?.due || current.due !== expectedDue || current.sealed !== sealed || current.attempts >= 3) return;
      const claimed = { sealed, due: null, attempts: current.attempts + 1 };
      await tx.put("lease", claimed);
      await tx.deleteAlarm();
      return claimed;
    });
    if (!claim) return;
    const lease = await unseal(this.env, sealed);
    if (!lease || lease.receipt?.pending) return;
    try {
      await release(lease.token, lease.receipt);
    } catch (error) {
      if (error?.retryable === true && claim.attempts < 3) {
        const due = Date.now() + 60000;
        await this.storage.transaction(async tx => {
          await tx.put("lease", { ...claim, due });
          await tx.setAlarm(due);
        });
      }
      return;
    }
    await this.storage.delete("lease");
  }

  async alarm() {
    const lease = await this.storage.get("lease");
    if (!lease?.sealed || !lease.due || lease.due > Date.now()) return;
    if (this.abort?.sealed === lease.sealed) return this.abort.finish();
    return this.reclaim(lease.sealed, lease.due);
  }
}
