import { readLink, renewLink, seal, unseal } from "./link.js";
import { launch, release } from "./runtime.js";
import { openRenderer } from "./kernel.js";
import { cacheAccess } from "./cache.js";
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
    const continuous = searchParams.get("continuous") === "1";
    const sub = request.headers.get("x-lesson-sub");
    if (gpu && !sub) return new Response("Owner required", { status: 403 });
    const [phone, client] = Object.values(new WebSocketPair());
    client.binaryType = "arraybuffer";
    client.accept();
    this.busy = true;
    const holder = gpu ? {} : null;
    let closed = false, cleanup, provision, sealed, finishing, releasing;
    let expires, deadline, renew, renewing;
    const send = event => {
      if (!closed && client.readyState === 1) {
        try { client.send(JSON.stringify(event)); } catch { finish(); }
      }
    };
    const status = message => send({ type: "status", message });
    // A renderer failure and a simultaneous disconnect share the same release.
    const releaseGpu = () => releasing ??= (async () => {
      if (!provision) return;
      await provision.catch(() => {});
      await renewing;
      renew = undefined;
      clearTimeout(deadline);
      if (this.abort?.expire === expire) this.abort = undefined;
      delete holder.render;
      try { holder.close?.(); }
      finally { if (sealed) await this.reclaim(sealed, expires); }
    })();
    const finish = () => {
      if (closed) return finishing;
      closed = true;
      clearTimeout(deadline);
      finishing = releaseGpu().finally(() => { this.busy = false; });
      this.ctx.waitUntil(finishing);
      cleanup?.();
      if (client.readyState === 1) client.close(1000);
      return finishing;
    };
    // Keep enough token lifetime to verify release, including recovery alarms.
    // This deadline owns the GPU only. The live conversation has no app timer.
    const expire = async () => {
      if (closed || releasing) return releasing;
      if (Date.now() < expires || renewing) return;
      if (!holder?.render) return finish();
      if (renew) {
        // One refresh per deadline even when the alarm and timer arrive together.
        renewing = renew().then(() => true, () => false);
        const updated = await renewing;
        renewing = undefined;
        if (updated || closed || releasing) return;
      }
      send({ type: "status", gpu: false, message: "Google 연결 만료 전에 기본 립싱크로 전환했어요. 계속 이야기하세요." });
      return releaseGpu();
    };
    client.addEventListener("close", finish);
    client.addEventListener("error", finish);
    client.addEventListener("message", e => {
      if (typeof e.data === "string" && e.data === '{"type":"stop"}') finish();
    });

    const prepare = async () => {
      try {
        let link = await readLink(request, this.env, { sub });
        if (!link || link.expires < Date.now() + 20 * 60000) throw Error("Colab을 다시 연결하세요.");
        expires = link.expires - 5 * 60000;
        const previous = await this.storage.get("lease");
        if (previous) throw Error(previous.due ? "지난 GPU 종료를 확인하고 있어요."
          : "지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
        if (closed) return;
        let owned;
        const save = async (receipt, grant = link) => {
          const due = grant.expires - 5 * 60000;
          const next = receipt && await seal(this.env, { receipt, token: grant.token }, grant.expires);
          await this.storage.transaction(async tx => {
            const current = await tx.get("lease");
            if (sealed ? current?.sealed !== sealed || current.due !== expires : current !== undefined) {
              throw Error("지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
            }
            if (receipt === null) {
              await tx.delete("lease");
              await tx.deleteAlarm();
            } else {
              await tx.put("lease", { sealed: next, due, attempts: 0 });
              if (!sealed || expires !== due) await tx.setAlarm(due);
            }
          });
          sealed = next;
          expires = due;
          if (receipt?.owned) owned = receipt;
          this.abort = sealed ? { sealed, expire } : undefined;
        };
        // Store the promise before launch can invoke a callback that closes the socket.
        provision = Promise.resolve().then(() => launch(link.token, this.env.COLAB_GPU, save, status, () => closed));
        const connection = await provision;
        if (closed) return;
        const cache = await cacheAccess(this.env);
        if (closed) return;
        const renderer = await openRenderer(connection, status, cache);
        if (closed) return renderer?.close();
        if (typeof renderer?.render !== "function") {
          renderer?.close();
          throw Error("GPU를 준비하지 못했어요.");
        }
        Object.assign(holder, renderer, {
          render: async (...args) => {
            try { return await renderer.render(...args); }
            catch (error) {
              this.ctx.waitUntil(releaseGpu());
              throw error;
            }
          },
        });
        const schedule = () => {
          clearTimeout(deadline);
          deadline = setTimeout(() => this.ctx.waitUntil(expire()), expires - Date.now());
        };
        if (link.refresh) renew = async () => {
          const next = await renewLink(this.env, link.refresh);
          if (closed || releasing || !owned || next.expires < Date.now() + 20 * 60000) {
            throw Error("Google 연결을 갱신하지 못했어요.");
          }
          await save(owned, next);
          link = next;
          schedule();
        };
        schedule();
      } catch (error) {
        if (closed) return;
        const message = error?.message || "";
        const reason = /^(Colab|Google|선택한|지난 GPU|GPU |입 모양)/.test(message)
          ? message : "GPU를 준비하지 못했어요.";
        send({ type: "error", message: reason + " GPU를 끄고 음성으로 대화할 수 있어요." });
        finish();
      }
    };

    this.ctx.waitUntil((async () => {
      if (gpu) await prepare();
      if (closed) return;
      try {
        status("음성 모델 연결 중");
        if (closed || client.readyState !== 1) return finish();
        cleanup = await talk(client, this.env, searchParams.get("provider"), holder, finish, continuous);
        if (closed) cleanup();
      } catch {
        send({ type: "error", message: "음성 연결을 준비하지 못했어요. 연결과 설정을 확인하세요." });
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
    if (this.abort?.sealed === lease.sealed) return this.abort.expire();
    return this.reclaim(lease.sealed, lease.due);
  }
}
