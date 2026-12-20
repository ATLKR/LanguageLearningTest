import { readLink, renewLink, seal, unseal } from "./link.js";
import { launch, release } from "./runtime.js";
import { openRenderer } from "./kernel.js";
import { cacheAccess } from "./cache.js";
import { talk, talkWebRTC } from "./talk.js";
import { WebRTCError } from "./webrtc.js";

export const ROOM = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/;
const REJOIN_MS = 10 * 60000;
// A pre-warmed GPU that never turns into a lesson is returned after this window.
const PREWARM_IDLE_MS = 10 * 60000;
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

function idleLimitMs(minutes) {
  return (Number.isFinite(minutes) && minutes > 0 ? minutes : GPU_IDLE_MS / 60000) * 60000;
}

export function idleExpired(lastActive, now, minutes) {
  return !(now - lastActive < idleLimitMs(minutes));
}

function prewarmLimitMs(env) {
  const idle = idleLimitMs(Number(env?.GPU_IDLE_MINUTES));
  const configured = Number(env?.GPU_PREWARM_MINUTES);
  return Math.min(idle, Number.isFinite(configured) && configured > 0 ? configured * 60000 : PREWARM_IDLE_MS);
}

function safeGpuMessage(error) {
  const message = error?.message || "";
  return /^(Colab|Google|선택한|지난 GPU|GPU |입 모양)/.test(message)
    ? message : "GPU를 준비하지 못했어요.";
}

async function rendererHealthy(renderer) {
  if (!renderer || typeof renderer.render !== "function") return false;
  if (typeof renderer.alive === "function" && !renderer.alive()) return false;
  if (typeof renderer.ping === "function") {
    try { await renderer.ping(); }
    catch { return false; }
  }
  return true;
}

// One object for the personal tutor. Only a confirmed creation may be released.
export class Lesson {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
    this.gpu = null;
    this.gpuError = null;
    this.warming = false;
    this.webrtc = null;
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

  async storeLease(tx, lease, slot) {
    const detachedUntil = slot.inUse ? this.session?.returnBy() ?? undefined : undefined;
    const warmUntil = !slot.inUse ? slot.warmUntil ?? undefined : undefined;
    const record = { ...lease, detachedUntil };
    if (warmUntil !== undefined) record.warmUntil = warmUntil;
    else delete record.warmUntil;
    await tx.put("lease", record);
    await tx.setAlarm(Math.min(lease.due, detachedUntil || Infinity, warmUntil || Infinity));
  }

  syncLease(slot) {
    if (!slot?.sealed || slot.releasing) return Promise.resolve();
    const expected = slot.sealed;
    const task = this.storage.transaction(async tx => {
      const lease = await tx.get("lease");
      if (!slot.releasing && lease?.due && lease.sealed === expected) {
        await this.storeLease(tx, lease, slot);
      }
    });
    this.ctx.waitUntil(task);
    return task;
  }

  scheduleSlotTimers(slot) {
    clearTimeout(slot.deadline);
    clearTimeout(slot.warmTimer);
    if (slot.canceled || slot.releasing) return;
    if (slot.expires) {
      slot.deadline = setTimeout(() => this.ctx.waitUntil(this.expireGpu(slot)), Math.max(0, slot.expires - Date.now()));
    }
    if (!slot.inUse && slot.warmUntil) {
      slot.warmTimer = setTimeout(() => this.ctx.waitUntil(this.expireGpu(slot)), Math.max(0, slot.warmUntil - Date.now()));
    }
  }

  gpuStatus() {
    const slot = this.gpu;
    if (slot && !slot.inUse && !slot.releasing) {
      const dead = slot.state === "ready" && slot.renderer?.alive?.() === false;
      const expired = (slot.warmUntil && Date.now() >= slot.warmUntil) || (slot.expires && Date.now() >= slot.expires);
      if (dead || expired) {
        this.log(dead ? "lesson.gpu_lost" : "lesson.gpu_warm_expired");
        this.ctx.waitUntil(this.releaseGpu(slot));
        return { state: "idle", phase: null, message: "", warmUntil: null, busy: !!this.busy };
      }
    }
    if (slot && slot.state !== "releasing") {
      return {
        state: slot.state,
        phase: slot.phase,
        message: slot.message || "",
        warmUntil: slot.inUse ? null : slot.warmUntil ?? null,
        busy: !!this.busy,
      };
    }
    if (this.gpuError) {
      return { state: "error", phase: null, message: this.gpuError, warmUntil: null, busy: !!this.busy };
    }
    return { state: "idle", phase: null, message: "", warmUntil: null, busy: !!this.busy };
  }

  releaseGpu(slot = this.gpu) {
    if (!slot) return Promise.resolve();
    return slot.releasing ??= (async () => {
      slot.canceled = true;
      slot.state = "releasing";
      slot.phase = null;
      slot.warmUntil = null;
      clearTimeout(slot.warmTimer);
      clearTimeout(slot.deadline);
      try {
        if (slot.provision) await slot.provision.catch(() => {});
        await slot.renewing;
        slot.renew = undefined;
        if (this.abort?.sealed === slot.sealed) this.abort = undefined;
        const renderer = slot.renderer;
        slot.renderer = null;
        try { renderer?.close?.(); }
        finally { if (slot.sealed) await this.reclaim(slot.sealed, slot.expires); }
      } finally {
        if (this.gpu === slot) this.gpu = null;
      }
    })();
  }

  parkGpu(slot, lastActive) {
    if (!slot || slot !== this.gpu || slot.state !== "ready" || slot.canceled || slot.releasing) {
      return this.releaseGpu(slot);
    }
    if (slot.renderer?.alive?.() === false) {
      this.log("lesson.gpu_lost");
      return this.releaseGpu(slot);
    }
    const now = Date.now();
    const limit = idleLimitMs(Number(this.env.GPU_IDLE_MINUTES));
    const warmUntil = Math.min(now + limit, lastActive + limit);
    if (warmUntil <= now || slot.expires <= now) {
      return this.releaseGpu(slot);
    }
    slot.inUse = false;
    slot.onReleased = null;
    slot.onDetachExpired = null;
    slot.onAbort = null;
    slot.onPhase = null;
    slot.warmUntil = warmUntil;
    slot.message = "GPU 준비 완료";
    this.log("lesson.gpu_warm");
    this.scheduleSlotTimers(slot);
    return this.syncLease(slot);
  }

  async expireGpu(slot) {
    if (!slot || slot.releasing) return slot?.releasing;
    if (slot.inUse) {
      if (slot.onDetachExpired?.()) return slot.onDetachExpired(true);
      if (Date.now() < slot.expires || slot.renewing) return;
      if (slot.state !== "ready") return slot.onAbort?.();
      if (slot.renew) {
        // One refresh per deadline even when the alarm and timer arrive together.
        slot.renewing = slot.renew().then(() => true, () => false);
        const updated = await slot.renewing;
        slot.renewing = undefined;
        if (updated || slot.canceled || slot.releasing) return;
      }
      slot.onReleased?.("Google 연결 만료 전에 기본 립싱크로 전환했어요. 계속 이야기하세요.");
      return this.releaseGpu(slot);
    }
    // Never refresh an OAuth token outside an active lesson.
    if ((slot.warmUntil && Date.now() >= slot.warmUntil) || Date.now() >= slot.expires) {
      this.log("lesson.gpu_warm_expired");
      return this.releaseGpu(slot);
    }
  }

  async startGpu(link, { inUse, status, onPhase, onDetachExpired, onAbort } = {}) {
    this.gpuError = null;
    if (this.gpu?.releasing) await this.gpu.releasing;
    let previous = await this.storage.get("lease");
    // An evicted isolate may have left a warm lease behind; reclaim it cleanly before allocating fresh.
    if (previous?.warmUntil && previous.due) {
      this.log("lesson.gpu_fallback");
      await this.reclaim(previous.sealed, previous.due);
      previous = await this.storage.get("lease");
    }
    if (previous) {
      this.log("lesson.lease_blocked", { scheduled: !!previous.due });
      throw Error(previous.due ? "지난 GPU 종료를 확인하고 있어요."
        : "지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
    }
    const prewarmMs = prewarmLimitMs(this.env);
    const slot = {
      state: "warming",
      phase: "gpu",
      message: "Colab GPU 준비 중",
      inUse: !!inUse,
      warmUntil: inUse ? null : Date.now() + prewarmMs,
      expires: link.expires - 5 * 60000,
      link,
      sealed: null,
      owned: null,
      provision: null,
      renderer: null,
      canceled: false,
      releasing: null,
      renewing: null,
      renew: null,
      deadline: null,
      warmTimer: null,
      listeners: new Set(status ? [status] : []),
      onReleased: null,
      onDetachExpired: onDetachExpired || null,
      onAbort: onAbort || null,
      onPhase: onPhase || null,
    };
    this.gpu = slot;
    const emitStatus = message => {
      slot.message = message;
      for (const listener of slot.listeners) listener(message);
    };
    const save = async (receipt, grant = slot.link) => {
      const due = grant.expires - 5 * 60000;
      const next = receipt && await seal(this.env, { receipt, token: grant.token }, grant.expires);
      await this.storage.transaction(async tx => {
        const current = await tx.get("lease");
        if (slot.sealed ? current?.sealed !== slot.sealed || current.due !== slot.expires : current !== undefined) {
          throw Error("지난 GPU 종료 여부를 Colab에서 직접 확인해 주세요.");
        }
        if (receipt === null) {
          await tx.delete("lease");
          await tx.deleteAlarm();
        } else {
          await this.storeLease(tx, { sealed: next, due, attempts: 0 }, slot);
        }
      });
      slot.sealed = next;
      slot.expires = due;
      if (receipt?.owned) slot.owned = receipt;
      this.abort = slot.sealed ? { sealed: slot.sealed, expire: () => this.expireGpu(slot) } : undefined;
    };
    slot.save = save;
    slot.bindRenew = () => {
      if (!slot.link.refresh) return;
      slot.renew = async () => {
        const next = await renewLink(this.env, slot.link.refresh);
        if (slot.canceled || slot.releasing || !slot.owned || next.expires < Date.now() + 20 * 60000) {
          throw Error("Google 연결을 갱신하지 못했어요.");
        }
        await save(slot.owned, next);
        slot.link = next;
        this.scheduleSlotTimers(slot);
      };
    };

    if (!inUse) this.log("lesson.gpu_warm_start");
    slot.readyPromise = (async () => {
      try {
        if (slot.canceled) return;
        this.log("lesson.allocating");
        // Store the promise before launch can invoke a callback that closes the socket.
        slot.provision = Promise.resolve().then(() =>
          launch(slot.link.token, this.env.COLAB_GPU, save, emitStatus, () => slot.canceled)
        );
        const connection = await slot.provision;
        if (slot.canceled) return;
        slot.phase = "renderer";
        slot.onPhase?.("renderer");
        this.log("lesson.allocated");
        const cache = await cacheAccess(this.env);
        if (slot.canceled) return;
        const renderer = await openRenderer(connection, emitStatus, cache, () => {
          if (slot.canceled || slot.releasing || this.gpu !== slot || slot.state !== "ready") return;
          this.log("lesson.gpu_lost");
          if (slot.inUse) slot.onReleased?.("GPU 연결이 끊겨 기본 립싱크와 음성으로 계속합니다.");
          this.ctx.waitUntil(this.releaseGpu(slot));
        });
        if (slot.canceled) {
          renderer?.close?.();
          return;
        }
        if (typeof renderer?.render !== "function") {
          renderer?.close?.();
          throw Error("GPU를 준비하지 못했어요.");
        }
        slot.renderer = renderer;
        slot.state = "ready";
        slot.phase = null;
        slot.message = "GPU 준비 완료";
        slot.bindRenew();
        if (!slot.inUse) {
          slot.warmUntil = Date.now() + prewarmMs;
          await this.syncLease(slot);
        }
        this.scheduleSlotTimers(slot);
        this.log("lesson.gpu_ready");
        return slot;
      } catch (error) {
        if (!slot.canceled) {
          this.log("lesson.gpu_error", { stage: slot.phase || "gpu" });
          if (!slot.inUse) this.gpuError = safeGpuMessage(error);
          this.ctx.waitUntil(this.releaseGpu(slot));
        }
        throw error;
      }
    })();
    return slot;
  }

  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    const gpu = searchParams.get("gpu") === "1";
    const continuous = searchParams.get("continuous") === "1";
    const level = ["a1", "b1", "b2"].includes(searchParams.get("level")) ? searchParams.get("level") : "";
    const remember = searchParams.get("memory") === "1";
    const sub = request.headers.get("x-lesson-sub");
    const json = (data, status = 200) => Response.json(data, {
      status, headers: { "Cache-Control": "private, no-store" },
    });
    if (pathname === "/api/diagnostics") {
      if (!sub || request.method !== "GET") return new Response(null, { status: 403 });
      const lease = await this.storage.get("lease");
      return json({
        busy: !!this.busy,
        phase: this.session?.phase() ?? null,
        returnBy: this.session?.returnBy() ?? null,
        hasLease: !!lease,
        alarm: await this.storage.getAlarm(),
        recent: this.storage.kv.get("recent") || [],
      });
    }
    if (pathname === "/api/gpu/status") {
      if (!sub || request.method !== "GET") return new Response(null, { status: 403 });
      return json(this.gpuStatus());
    }
    if (pathname === "/api/gpu/release") {
      if (!sub || request.method !== "POST") return new Response(null, { status: 403 });
      if (this.busy) return new Response(null, { status: 409 });
      this.gpuError = null;
      if (this.gpu) this.ctx.waitUntil(this.releaseGpu(this.gpu));
      return new Response(null, { status: 204 });
    }
    if (pathname === "/api/gpu/warm") {
      if (!sub || request.method !== "POST") return new Response(null, { status: 403 });
      if (this.busy || this.warming) return json(this.gpuStatus());
      const current = this.gpuStatus();
      if (current.state === "warming") return json(current);
      if (current.state === "ready" && this.gpu && !this.gpu.inUse) {
        // Refresh the pre-warm window when the owner reloads or re-enables the toggle.
        const nextWarm = Date.now() + prewarmLimitMs(this.env);
        if (nextWarm > (this.gpu.warmUntil || 0)) {
          this.gpu.warmUntil = nextWarm;
          this.scheduleSlotTimers(this.gpu);
          this.syncLease(this.gpu);
        }
        return json(this.gpuStatus());
      }
      this.warming = true;
      try {
        const link = await readLink(request, this.env, { sub });
        if (!link || link.expires < Date.now() + 20 * 60000) {
          return json({ state: "error", message: "Colab을 다시 연결하세요." }, 403);
        }
        if (this.busy || (this.gpu && (this.gpu.state === "warming" || this.gpu.state === "ready"))) {
          return json(this.gpuStatus());
        }
        const slot = await this.startGpu(link, { inUse: false });
        this.ctx.waitUntil(slot.readyPromise.catch(() => {}));
        return json(this.gpuStatus());
      } catch (error) {
        const message = safeGpuMessage(error);
        this.gpuError = message;
        return json({ state: "error", phase: null, message, warmUntil: null, busy: !!this.busy }, 409);
      } finally {
        this.warming = false;
      }
    }
    if (pathname === "/api/live/webrtc") {
      if (!sub || request.method !== "POST") return new Response(null, { status: 403 });
      let body;
      try { body = await request.json(); }
      catch { return json({ error: "invalid_body" }, 400); }
      const { sdp, token } = body || {};
      if (typeof sdp !== "string" || !sdp || typeof token !== "string" || !token) {
        return json({ error: "invalid_body" }, 400);
      }
      if (!this.webrtc) return json({ error: "no_active_session" }, 409);
      if (this.webrtc.sub !== sub) return json({ error: "owner_only" }, 403);
      if (!this.webrtc.handle.matchesToken(token)) return json({ error: "invalid_token" }, 403);
      try {
        const answer = await this.webrtc.handle.negotiate(sdp);
        this.log("lesson.webrtc_sdp");
        return json(answer, 200);
      } catch (error) {
        if (error instanceof WebRTCError) {
          return json({ error: error.code, message: error.message }, error.status);
        }
        return json({ error: "webrtc_failed", message: "WebRTC 연결을 준비하지 못했어요." }, 502);
      }
    }
    const provider = searchParams.get("provider");
    const webrtc = provider === "openai" && searchParams.get("transport") === "webrtc";
    const room = searchParams.get("room");
    if ((gpu || room) && !sub) return new Response("Owner required", { status: 403 });
    const matches = room && this.session?.room === room && this.session.sub === sub;
    if (request.method === "POST" && pathname === "/api/live/stop") {
      if (!matches) return new Response(null, { status: 410 });
      this.session.finish(true);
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
    // Starting an audio-only lesson releases any unused warm GPU so it does not keep billing.
    if (!gpu && this.gpu && !this.gpu.inUse) {
      this.ctx.waitUntil(this.releaseGpu(this.gpu));
    }
    const holder = gpu ? {} : null;
    let closed = false, voice, activeSlot, finishing;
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
        if (event.type === "error") return finish(true);
        detach();
      }
    };
    const send = event => {
      if (closed) return;
      if (event.type === "status") pendingStatus = event;
      if (event.type === "mode") mode = event;
      if (event.type === "ready" || event.type === "webrtc_ready") {
        stage = "ready";
        if (event.type === "ready") ready = event;
        this.log("lesson.voice_ready", { gpu: !!event.gpu });
      }
      deliver(event);
    };
    const status = message => send({ type: "status", message });
    const dropHolder = message => {
      if (holder) delete holder.render;
      clearTimeout(idleTimer);
      if (message && !closed) send({ type: "status", gpu: false, message });
    };
    const finish = (forceRelease = false) => {
      if (closed) return finishing;
      closed = true;
      this.session = undefined;
      this.log("lesson.finish", { stage });
      clearTimeout(graceTimer);
      clearTimeout(idleTimer);
      if (holder) delete holder.render;
      const slot = activeSlot;
      activeSlot = null;
      let teardown = Promise.resolve();
      if (slot) {
        slot.listeners.delete(status);
        slot.onPhase = null;
        slot.onReleased = null;
        slot.onDetachExpired = null;
        slot.onAbort = null;
        // Keep a healthy renderer warm after a normal lesson end; aborting during boot
        // or an explicit stop / expiry releases immediately.
        if (forceRelease || slot.state !== "ready") teardown = this.releaseGpu(slot);
        else teardown = this.parkGpu(slot, lastActive);
      }
      finishing = teardown.finally(() => { this.busy = false; });
      this.ctx.waitUntil(finishing);
      voice?.cleanup?.();
      if (socket?.readyState === 1) socket.close(1000);
      return finishing;
    };
    const expireDetach = (run = false) => {
      if (!detachedUntil || Date.now() < detachedUntil) return false;
      if (!run) return true;
      this.log("lesson.expired", { stage });
      return finish(true);
    };
    const setGrace = until => {
      clearTimeout(graceTimer);
      detachedUntil = until;
      if (until) graceTimer = setTimeout(() => this.ctx.waitUntil(
        activeSlot ? this.expireGpu(activeSlot) : (expireDetach() ? expireDetach(true) : Promise.resolve())
      ), REJOIN_MS);
      if (activeSlot) this.syncLease(activeSlot);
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
        this.ctx.waitUntil(expireDetach(true));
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
        if (data === '{"type":"stop"}') return finish();
        if (data === '{"type":"detach"}') return detach();
        if (voicedPacket(data) || !(data instanceof ArrayBuffer)) lastActive = Date.now();
        client.dispatchEvent(new MessageEvent("message", { data }));
      });
      if (resume) {
        this.log("lesson.resume", { stage });
        if (!ready && !voice?.webrtc && pendingStatus) deliver(pendingStatus);
        if (voice?.webrtc) {
          const gpu = !!holder?.render;
          if (!gpu) deliver({ type: "status", gpu: false, message: "기본 립싱크로 대화를 이어갑니다." });
          this.ctx.waitUntil(voice.webrtc.reinit());
        } else if (ready) {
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

    const bindSlot = slot => {
      activeSlot = slot;
      slot.onReleased = message => {
        dropHolder(message);
        if (activeSlot === slot) activeSlot = null;
      };
      slot.onDetachExpired = expireDetach;
      slot.onAbort = () => finish(true);
      const renderer = slot.renderer;
      Object.assign(holder, renderer, {
        render: async (...args) => {
          try { return await renderer.render(...args); }
          catch (error) {
            dropHolder();
            if (activeSlot === slot) activeSlot = null;
            this.ctx.waitUntil(this.releaseGpu(slot));
            throw error;
          }
        },
      });
      const minutes = Number(this.env.GPU_IDLE_MINUTES);
      const watchIdle = () => {
        idleTimer = setTimeout(() => {
          if (closed || !holder.render) return;
          if (!idleExpired(lastActive, Date.now(), minutes)) return watchIdle();
          this.log("lesson.gpu_idle");
          dropHolder("오래 조용해서 GPU 립싱크를 접었어요. 대화는 그대로 이어집니다.");
          if (activeSlot === slot) activeSlot = null;
          this.ctx.waitUntil(this.releaseGpu(slot));
        }, 60000);
      };
      watchIdle();
    };

    const prepare = async () => {
      try {
        const link = await readLink(request, this.env, { sub });
        if (!link || link.expires < Date.now() + 20 * 60000) throw Error("Colab을 다시 연결하세요.");
        if (closed) return;
        this.gpuError = null;
        if (this.gpu?.releasing) await this.gpu.releasing;
        if (closed) return;

        // 1. Reuse a warm, verified renderer if one is already ready.
        if (this.gpu?.state === "ready" && !this.gpu.inUse) {
          const warm = this.gpu;
          warm.inUse = true;
          warm.warmUntil = null;
          clearTimeout(warm.warmTimer);
          const valid = warm.expires > Date.now() && await rendererHealthy(warm.renderer);
          if (closed) {
            if (valid) await this.parkGpu(warm, lastActive);
            else await this.releaseGpu(warm);
            return;
          }
          if (valid) {
            if (link.refresh && !warm.link.refresh) {
              warm.link = { ...warm.link, refresh: link.refresh };
              warm.bindRenew();
            }
            await this.syncLease(warm);
            this.scheduleSlotTimers(warm);
            this.log("lesson.gpu_reused");
            bindSlot(warm);
            return;
          }
          this.log("lesson.gpu_fallback");
          await this.releaseGpu(warm);
          if (closed) return;
        }

        // 2. Join a pre-warm already in flight instead of starting a second allocation.
        let slot;
        if (this.gpu?.state === "warming" && !this.gpu.inUse) {
          slot = this.gpu;
          slot.inUse = true;
          slot.warmUntil = null;
          clearTimeout(slot.warmTimer);
          stage = slot.phase || "gpu";
          slot.listeners.add(status);
          slot.onPhase = next => { stage = next; };
          slot.onDetachExpired = expireDetach;
          slot.onAbort = () => finish(true);
          activeSlot = slot;
          if (slot.message) status(slot.message);
          this.syncLease(slot);
          this.log("lesson.gpu_joined");
        } else {
          // 3. Cold start (or fallback after a dead warm renderer).
          slot = await this.startGpu(link, {
            inUse: true,
            status,
            onPhase: next => { stage = next; },
            onDetachExpired: expireDetach,
            onAbort: () => finish(true),
          });
          activeSlot = slot;
        }
        await slot.readyPromise;
        slot.listeners.delete(status);
        slot.onPhase = null;
        if (closed || slot.canceled || slot.state !== "ready") return;
        bindSlot(slot);
      } catch (error) {
        if (closed) return;
        const reason = safeGpuMessage(error);
        send({ type: "error", message: reason + " GPU를 끄고 음성으로 대화할 수 있어요." });
        finish(true);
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
      const startWs = async () => {
        try {
          if (closed || !socket || voice !== current) return;
          current.cleanup = await talk(client, this.env, provider, holder, lost, continuous, send, level, sub, remember);
          if (closed || voice !== current) current.cleanup();
        } catch {
          send({ type: "error", message: "음성 연결을 준비하지 못했어요. 연결과 설정을 확인하세요." });
          lost();
        }
      };
      try {
        status("음성 모델 연결 중");
        if (closed || !socket) return;
        voice = current;
        if (webrtc) {
          const onFallback = () => {
            if (closed || current !== voice) return;
            if (this.webrtc?.handle === current.webrtc) this.webrtc = null;
            current.webrtc = null;
            this.log("lesson.webrtc_fallback");
            this.ctx.waitUntil(startWs());
          };
          current.webrtc = await talkWebRTC(client, this.env, holder, lost, send, level, sub, remember, onFallback);
          current.cleanup = () => {
            if (this.webrtc?.handle === current.webrtc) this.webrtc = null;
            current.webrtc?.cleanup();
          };
          if (closed || voice !== current) current.cleanup();
          else this.webrtc = { sub, handle: current.webrtc };
          return;
        }
        await startWs();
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
    const next = lease?.due
      ? Math.min(lease.due, lease.detachedUntil || Infinity, lease.warmUntil || Infinity)
      : Infinity;
    if (!lease?.sealed || !lease.due || next > Date.now()) return;
    if (this.abort?.sealed === lease.sealed) return this.abort.expire();
    return this.reclaim(lease.sealed, lease.due);
  }
}
