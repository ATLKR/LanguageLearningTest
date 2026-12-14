import { readLink, renewLink, seal, unseal } from "./link.js";
import { launch, release } from "./runtime.js";
import { openRenderer } from "./kernel.js";
import { cacheAccess } from "./cache.js";
import { talk } from "./talk.js";

export const ROOM = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const REJOIN_MS = 10 * 60000;
// Colab bills a connected runtime by the minute, so a stalled lesson gives it back.
const GPU_IDLE_MS = 15 * 60000;

// An open microphone streams room noise forever; only about 2% full scale counts as a voice.
export function voicedPacket(data) {
  if (!(data instanceof ArrayBuffer) || !data.byteLength || data.byteLength % 2) return false;
  const pcm = new Int16Array(data);
  let energy = 0;
  for (let i = 0; i < pcm.length; i++) energy += pcm[i] * pcm[i];
  return Math.sqrt(energy / pcm.length) > 655;
}

export function idleExpired(lastActive, now, minutes) {
  const limit = (Number.isFinite(minutes) && minutes > 0 ? minutes : GPU_IDLE_MS / 60000) * 60000;
  return !(now - lastActive < limit);
}

// One object for the personal tutor. Only a confirmed creation may be released.
export class Lesson {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
  }

  log(event, fields = {}) {
    console.log({ event, ...fields });
    // Keep only timestamps and fixed event names for the owner's phone.
    const kv = this.storage.kv;
    if (!kv) return;
    try {
      const recent = kv.get("recent") || [];
      kv.put("recent", [{ at: Date.now(), event }, ...recent.slice(0, 23)]);
    } catch {
      console.warn({ event: "diagnostics.write_failed" });
    }
  }

  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const gpu = searchParams.get("gpu") === "1";
    const continuous = searchParams.get("continuous") === "1";
    const level = ["a1", "b1", "b2"].includes(searchParams.get("level")) ? searchParams.get("level") : "";
    const remember = searchParams.get("memory") === "1";
    const sub = request.headers.get("x-lesson-sub");
    if (pathname === "/api/diagnostics") {
      if (!sub || request.method !== "GET") return new Response(null, { status: 403 });
      const lease = await this.storage.get("lease");
      return Response.json({
        busy: !!this.busy,
        phase: this.session?.phase() ?? null,
        returnBy: this.session?.returnBy() ?? null,
        hasLease: !!lease,
        alarm: await this.storage.getAlarm(),
        recent: this.storage.kv.get("recent") || [],
      }, { headers: { "Cache-Control": "private, no-store" } });
    }
    const provider = searchParams.get("provider");
    const room = searchParams.get("room");
    if ((gpu || room) && !sub) return new Response("Owner required", { status: 403 });
    const matches = room && this.session?.room === room && this.session.sub === sub;
    if (request.method === "POST" && pathname === "/api/live/stop") {
      if (!matches) return new Response(null, { status: 410 });
      this.session.finish();
      return new Response(null, { status: 204 });
    }
    if (request.method !== "GET") return new Response(null, { status: 405 });
    if (searchParams.has("resume")) {
      if (!matches || !gpu || !continuous || searchParams.get("resume") !== "1" ||
          this.session.provider !== provider) return new Response(null, { status: 410 });
      return this.session.attach(true);
    }
    if (this.busy) return new Response("Session active", { status: 409 });
    if (room !== null && (!gpu || !continuous || !ROOM.test(room))) return new Response(null, { status: 400 });
    this.busy = true;
    const holder = gpu ? {} : null;
    let closed = false, voice, provision, sealed, finishing, releasing;
    let expires, deadline, renew, renewing;
    let socket, pendingStatus, ready, mode, detachedUntil, graceTimer, idleTimer;
    let lastActive = Date.now();
    let stage = gpu ? "gpu" : "voice";
    this.log("lesson.start", { gpu, continuous });
    // talk owns the model connection. It sees one channel across phone sockets.
    const client = new class extends EventTarget {
      get readyState() { return closed ? 3 : 1; }
      get bufferedAmount() { return socket?.bufferedAmount || 0; }
      get detached() { return !socket; }
    };
    const deliver = event => {
      lastActive = Date.now();
      if (!socket) return;
      try { socket.send(JSON.stringify(event)); }
      catch {
        // A failed error notice must not let a reconnect start another paid voice session.
        if (event.type === "error") return finish();
        detach();
      }
    };
    const send = event => {
      if (closed) return;
      if (event.type === "status") pendingStatus = event;
      if (event.type === "mode") mode = event;
      if (event.type === "ready") {
        stage = "ready";
        ready = event;
        this.log("lesson.voice_ready", { gpu: !!event.gpu });
      }
      deliver(event);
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
      this.session = undefined;
      this.log("lesson.finish", { stage });
      clearTimeout(graceTimer);
      clearTimeout(deadline);
      clearTimeout(idleTimer);
      finishing = releaseGpu().finally(() => { this.busy = false; });
      this.ctx.waitUntil(finishing);
      voice?.cleanup?.();
      if (socket?.readyState === 1) socket.close(1000);
      return finishing;
    };
    // Keep enough token lifetime to verify release, including recovery alarms.
    // This deadline owns the GPU only. The live conversation has no app timer.
    const expire = async () => {
      if (closed) return finishing;
      if (detachedUntil && Date.now() >= detachedUntil) {
        this.log("lesson.expired", { stage });
        return finish();
      }
      if (releasing) return releasing;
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
    // The single alarm guards both an abandoned phone and the token deadline.
    // Keep the original due for the release claim, even after an isolate reset.
    const storeLease = async (tx, lease) => {
      const cutoff = detachedUntil;
      await tx.put("lease", { ...lease, detachedUntil: cutoff });
      await tx.setAlarm(Math.min(lease.due, cutoff || Infinity));
    };
    const setGrace = until => {
      clearTimeout(graceTimer);
      detachedUntil = until;
      if (until) graceTimer = setTimeout(() => this.ctx.waitUntil(expire()), REJOIN_MS);
      if (!sealed || releasing) return;
      this.ctx.waitUntil(this.storage.transaction(async tx => {
        const lease = await tx.get("lease");
        if (!closed && !releasing && lease?.due && lease.sealed === sealed) await storeLease(tx, lease);
      }));
    };
    const disconnect = (code = 1000) => {
      const previous = socket;
      socket = undefined;
      client.dispatchEvent(new Event("detach"));
      if (previous.readyState === 1) previous.close(code);
    };
    const detach = () => {
      if (closed || !socket) return;
      if (!room) return finish();
      this.log("lesson.detach", { stage });
      setGrace(Date.now() + REJOIN_MS);
      disconnect();
    };
    const attach = resume => {
      if (detachedUntil && Date.now() >= detachedUntil) {
        this.ctx.waitUntil(expire());
        return new Response(null, { status: 410 });
      }
      if (socket) disconnect(4001);
      if (detachedUntil) setGrace(null);
      const [phone, next] = Object.values(new WebSocketPair());
      socket = next;
      next.binaryType = "arraybuffer";
      next.accept();
      const lost = () => { if (socket === next) detach(); };
      next.addEventListener("close", lost);
      next.addEventListener("error", lost);
      next.addEventListener("message", ({ data }) => {
        if (closed || socket !== next) return;
        if (voicedPacket(data) || !(data instanceof ArrayBuffer)) lastActive = Date.now();
        if (data === '{"type":"stop"}') return finish();
        if (data === '{"type":"detach"}') return detach();
        client.dispatchEvent(new MessageEvent("message", { data }));
      });
      if (resume) {
        this.log("lesson.resume", { stage });
        if (!ready && pendingStatus) deliver(pendingStatus);
        if (ready) {
          const gpu = !!holder.render;
          if (!gpu) deliver({ type: "status", gpu: false, message: "기본 립싱크로 대화를 이어갑니다." });
          deliver({ ...ready, gpu });
          if (mode) deliver(mode);
        } else if (socket && stage === "voice" && !voice) this.ctx.waitUntil(startVoice());
      }
      return new Response(null, { status: 101, webSocket: phone });
    };
    if (room) this.session = { room, sub, provider, attach, finish,
      phase: () => stage, returnBy: () => detachedUntil };

    const prepare = async () => {
      try {
        let link = await readLink(request, this.env, { sub });
        if (!link || link.expires < Date.now() + 20 * 60000) throw Error("Colab을 다시 연결하세요.");
        expires = link.expires - 5 * 60000;
        const previous = await this.storage.get("lease");
        if (previous) {
          this.log("lesson.lease_blocked", { scheduled: !!previous.due });
          throw Error(previous.due ? "지난 GPU 종료를 확인하고 있어요."
            : "지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
        }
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
              await storeLease(tx, { sealed: next, due, attempts: 0 });
            }
          });
          sealed = next;
          expires = due;
          if (receipt?.owned) owned = receipt;
          this.abort = sealed ? { sealed, expire } : undefined;
        };
        // Store the promise before launch can invoke a callback that closes the socket.
        this.log("lesson.allocating");
        provision = Promise.resolve().then(() => launch(link.token, this.env.COLAB_GPU, save, status, () => closed));
        const connection = await provision;
        if (closed) return;
        stage = "renderer";
        this.log("lesson.allocated");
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
        this.log("lesson.gpu_ready");
        const minutes = Number(this.env.GPU_IDLE_MINUTES);
        const watchIdle = () => {
          idleTimer = setTimeout(() => {
            if (closed || !holder.render) return;
            if (!idleExpired(lastActive, Date.now(), minutes)) return watchIdle();
            this.log("lesson.gpu_idle");
            send({ type: "status", gpu: false, message: "오래 조용해서 GPU 립싱크를 접었어요. 대화는 그대로 이어집니다." });
            this.ctx.waitUntil(releaseGpu());
          }, 60000);
        };
        watchIdle();
      } catch (error) {
        if (closed) return;
        this.log("lesson.gpu_error", { stage });
        const message = error?.message || "";
        const reason = /^(Colab|Google|선택한|지난 GPU|GPU |입 모양)/.test(message)
          ? message : "GPU를 준비하지 못했어요.";
        send({ type: "error", message: reason + " GPU를 끄고 음성으로 대화할 수 있어요." });
        finish();
      }
    };

    const startVoice = async () => {
      const current = {};
      const lost = () => {
        if (closed || current !== voice) return;
        if (socket || !room) return finish();
        this.log("lesson.voice_lost");
        voice = ready = undefined;
        stage = "voice";
      };
      try {
        status("음성 모델 연결 중");
        if (closed || !socket) return;
        voice = current;
        current.cleanup = await talk(client, this.env, provider, holder, lost, continuous, send, level, sub, remember);
        if (closed || voice !== current) current.cleanup();
      } catch {
        send({ type: "error", message: "음성 연결을 준비하지 못했어요. 연결과 설정을 확인하세요." });
        lost();
      }
    };
    const response = attach(false);
    this.ctx.waitUntil((async () => {
      if (gpu) await prepare();
      if (closed) return;
      stage = "voice";
      if (socket) await startVoice();
      else status("GPU 준비 완료 · 돌아오면 대화를 시작해요.");
    })());
    return response;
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
    this.log("lesson.release", { attempt: claim.attempts });
    const lease = await unseal(this.env, sealed);
    if (!lease || lease.receipt?.pending) {
      this.log("lesson.release_unverified");
      return;
    }
    try {
      await release(lease.token, lease.receipt);
    } catch (error) {
      if (error?.retryable === true && claim.attempts < 3) {
        const due = Date.now() + 60000;
        await this.storage.transaction(async tx => {
          await tx.put("lease", { ...claim, due });
          await tx.setAlarm(due);
        });
        this.log("lesson.release_retry", { attempt: claim.attempts });
      } else this.log("lesson.release_unverified");
      return;
    }
    await this.storage.delete("lease");
    this.log("lesson.released");
  }

  async alarm() {
    const lease = await this.storage.get("lease");
    this.log("lesson.alarm");
    if (!lease?.sealed || !lease.due || Math.min(lease.due, lease.detachedUntil || Infinity) > Date.now()) return;
    if (this.abort?.sealed === lease.sealed) return this.abort.expire();
    return this.reclaim(lease.sealed, lease.due);
  }
}
