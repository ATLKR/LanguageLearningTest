import assert from "node:assert/strict";
import { resolveObjectURL } from "node:buffer";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// No browser, network, hardware or real timers.
const read = name => readFileSync(new URL("../public/practice/" + name, import.meta.url), "utf8");
const noop = () => {};
const ui = Object.fromEntries([...read("index.html").matchAll(/ id="(\w+)"/g)].map(([, id]) => [
  id, { textContent:"", classList:{toggle:noop, remove:noop}, removeAttribute:noop,
    focus(position) { this.focused = position === undefined ? true : position.preventScroll === true },
    contains: () => false,
    setAttribute:(name, value) => { ui[id].attributes ||= {}; ui[id].attributes[name] = value },
    getAttribute(name) { return this.attributes?.[name] ?? null } },
]));
// A data attribute that can come and go, as in the DOM.
ui.micLevel.removeAttribute = function(name) { delete this.attributes?.[name] };
const provider = { value:"gemini" };
const radios = [{ value:"a1", checked:true }, { value:"b1", checked:false }, { value:"b2", checked:false }];
const track = { stop:noop };
let permissions = 0, ws, ctx, port, frame, pose, mode, cue, analyser;
const played = [];
class AudioContext {
  currentTime = 0;
  level = 1;
  createGain() {
    return { gain:{cancelScheduledValues:noop, setTargetAtTime:(value,at) => {
      if (at <= this.currentTime) this.level = value;
      (this.gainAt ||= []).push([value, at]);
    }}, connect:noop };
  }
  audioWorklet = { addModule:noop };
  constructor() { ctx = this; }
  resume() {}
  close() {}
  createMediaStreamSource() { return {connect:node => node}; }
  createAnalyser() { return analyser = {connect:noop, fftSize:128, getFloatTimeDomainData:noop, getByteFrequencyData:noop}; }
  createBuffer(_, n, rate) {
    const pcm = new Float32Array(n);
    return {duration:n/rate, length:n, getChannelData:() => pcm};
  }
  createBufferSource() {
    return {playbackRate:{}, connect(node){ this.output = node; }, start(t){ this.at = t; played.push(this); }, stop(){ this.stopped = true; }};
  }
}
class WebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  readyState = 1;
  sent = [];
  constructor(url) { ws = this; this.url = url; }
  send(data) {
    this.last = typeof data === "string" ? JSON.parse(data) : {type:"pcm"};
    this.sent.push(this.last.type);
  }
  emit(type, payload) { this.onmessage({ data:JSON.stringify({ type, ...payload }) }); }
  close() {}
}
const events = {}, storage = new Map(), disk = new Map();
const browser = vm.createContext({
  crypto, sessionStorage:{setItem:(k,v) => storage.set(k,v), getItem:k => storage.get(k), removeItem:k => storage.delete(k)},
  localStorage:{setItem:(k,v) => disk.set(k,v), getItem:k => disk.get(k), removeItem:k => disk.delete(k)},
  AudioContext, WebSocket, URL, Blob, TextEncoder, atob, btoa, performance, location:{href:"https://example.com/", protocol:"https:"},
  AudioWorkletNode:class { port = port = {postMessage:noop}; connect() {} },
  document:{ getElementById:id => ui[id],
    querySelector:sel => {
      if (!sel.includes('level')) return provider
      if (sel.includes(':checked')) return radios.find(radio => radio.checked)
      const value = /value="(\w+)"/.exec(sel)?.[1]
      return radios.find(radio => radio.value === value)
    },
    querySelectorAll:sel => sel.includes('level') ? radios : [provider],
    title: "Camille · 프랑스어 화상 수업",
    addEventListener:(type, fn) => { events[type] = fn; } },
  window:{addEventListener:(type, fn) => { events[type] = fn; }, scrollY:65, scrollTo(x,y){ this.scrollY = y; }},
  ResizeObserver:class { constructor(fn){ this.observe = el => { el.resize = fn; }; } },
  matchMedia:() => ({matches:false}),
  navigator:{mediaDevices:{getUserMedia:async () => {
    permissions++;
    return {getTracks:() => [track], getAudioTracks:() => [track]};
  }}},
  fetch:async () => ({ok:true, json:async () => ({owner:true, gemini:true, colab:true, linked:true})}),
  setTimeout:noop, clearTimeout:noop, setInterval:() => 1, clearInterval:noop,
  requestAnimationFrame:cb => { frame = cb; }, cancelAnimationFrame:noop,
  observe:state => { pose = state.pose?.[0]; mode = state.mode; cue = state.cue; },
});
vm.runInContext(read("live.js") + "\nscene = {update:observe}", browser);
await new Promise(resolve => setImmediate(resolve));
assert.equal(ui.preview.hidden, false);
ui.gestures.onclick({target:{tagName:"BUTTON", dataset:{expression:"surprised", gesture:"two"}, textContent:"둘"}});
frame();
assert.equal(cue.expression, "surprised");
assert.equal(cue.gesture, "two");
assert.equal(ws, undefined);
assert.equal(permissions, 0);
ui.preview.ontoggle();
frame();
assert.equal(cue, null);
ui.startMuted.checked = ui.gpu.checked = ui.balance.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
assert.equal(browser.window.scrollY, 0);
// The start button just left the page: focus moves into the lesson panel
// instead of falling back to <body>.
assert.equal(ui.practice.focused, true);
assert.equal(ws.url.searchParams.get("continuous"), "1");
assert.equal(ws.url.searchParams.get("level"), "a1");
// No record switch, no server copy: the worker is told so on the socket itself.
assert.equal(ws.url.searchParams.get("memory"), "0");
ws.emit("ready", {rate:24000, gpu:true});
assert.equal(permissions, 0);
assert.deepEqual(ws.sent, []);
// A fresh session is not idle; the invitation must wait for a real silence.
frame();
assert.ok(!ws.sent.includes("nudge"));
await ui.talk.onclick();
assert.equal(permissions, 1);
assert.deepEqual(ws.sent, ["start"]);
const voice = ui.status.textContent;
ws.emit("status", {message:"GPU"});
assert.equal(ui.status.textContent, voice);
assert.equal(ui.avatarStatus.textContent, "GPU");
const audio = {data:btoa("\0".repeat(19200))};
// A silent lesson gets one hello, then one invitation, each on its own clock.
// A fresh page must not wait ten seconds for its first hello.
const real = browser.performance.now.bind(browser.performance);
const sentBefore = ws.sent.slice(), lastBefore = ws.last;
let offset = 0;
browser.performance = { now: () => real() + offset };
const live = vm.runInContext("active", browser);
// The spectrum must be read as it is now: Web Audio's default .8 smoothing
// lags the mouth by most of a syllable.
assert.equal(analyser.smoothingTimeConstant, 0);
offset = 5000;
live.started = live.lastTurnAt = real();
frame();
assert.equal(ws.sent.at(-1), "nudge");
assert.deepEqual(ws.last, {type:"nudge", greeting:true});
frame();
assert.equal(ws.sent.filter(type => type === "nudge").length, 1);
offset = 30000;
frame();
assert.equal(ws.sent.filter(type => type === "nudge").length, 3);
assert.deepEqual(ws.last, {type:"nudge"});
frame();
assert.equal(ws.sent.filter(type => type === "nudge").length, 3);
// Leave the transport exactly as the rest of the script expects it.
offset = 0;
ws.sent.splice(0, ws.sent.length, ...sentBefore);
ws.last = lastBefore;
ws.emit("cue", {expression:"smile", gesture:"wave"});
ws.emit("audio", {...audio,id:1});
assert.equal(played.length, 1);
// The notice belongs to the answer that raised it; the next audio restores the label.
assert.equal(ui.avatarStatus.textContent, "Camille · GPU 립싱크 연결됨");
ws.emit("audio", {...audio,id:2});
ws.emit("frames", {id:2, frames:[btoa("a"),btoa("b")], fps:25});
ctx.currentTime = played[1].at;
frame();
assert.equal(pose, 97);
assert.equal(cue.gesture, "wave");
// A delayed earlier batch can still be inside the age limit. Never roll back.
ctx.currentTime += .01;
ws.emit("frames", {id:1, frames:Array(10).fill(btoa("x")), fps:25});
frame();
assert.equal(pose, 97);
const mic = value => port.onmessage({data:new Int16Array(640).fill(value).buffer});
mic(100); mic(100); mic(100);
assert.ok(!played[0].stopped);
mic(2600); mic(2600); mic(2600);
assert.ok(played.every(src => src.stopped));
assert.deepEqual(ws.sent, ["start", ...Array(6).fill("pcm"), "interrupt"]);
ws.emit("frames", {id:2, frames:["stale"], fps:25});
ctx.currentTime += .3;
frame();
assert.equal(pose, undefined);
assert.equal(cue, null);
ws.emit("caption", {role:"user",text:"Bonjour"});
// Old tutor packets may outlive the debounce. A provider interruption can replace end.
ws.emit("caption", {role:"tutor",text:"stale"});
ws.emit("cue",{gesture:"wave"});
ws.emit("audio",audio);
frame();
assert.equal(played.length,2);
assert.equal(ui.tutor.textContent,"");
assert.equal(cue,null);
ws.emit("interrupt");
ws.emit("audio", {...audio,id:3});
ws.emit("interrupt", {ack:true});
assert.equal(ui.user.textContent, "Bonjour");
assert.ok(!played[2].stopped);
ctx.currentTime = played[2].at + .1;
ws.emit("frames", {id:3, frames:[btoa("c")], fps:25});
frame();
assert.equal(pose, 99);
// Three loud packets span a brief gap between two chunks of the same reply.
ctx.currentTime = played[2].at + .4;
mic(2600);
played[2].onended();
mic(2600);
ws.emit("audio", {...audio,id:4});
mic(2600);
assert.ok(played[3].stopped);
assert.equal(ws.sent.at(-1), "interrupt");
ws.emit("interrupt",{ack:true});
ws.emit("end");
ws.emit("caption",{role:"tutor",text:"Salut"});
ws.emit("audio", {...audio,id:5});
assert.equal(ui.tutor.textContent,"Salut");
assert.equal(played.length,5);
ctx.currentTime = played[4].at + .14;
ws.emit("frames", {id:5, frames:[btoa("d")], fps:25});
frame();
assert.equal(pose, undefined);
ws.emit("interrupt");
assert.ok(played[4].stopped);
await ui.talk.onclick();
mic(2000);
assert.equal(ws.sent.at(-1), "end");
assert.equal(track.enabled, false);
ui.finish.onclick();
assert.equal(ws.sent.at(-1), "stop");
// Hiding the lesson dropped focus to <body>; it comes back to the start button.
assert.equal(ui.begin.focused, true);
ui.balance.checked = true;
ui.startMuted.checked = false;
ui.setup.onchange();
await ui.begin.onclick();
assert.equal(permissions, 1); // No mic during allocation
ws.emit("ready",{rate:16000,gpu:true});
await new Promise(resolve => setImmediate(resolve));
assert.equal(permissions, 2);
assert.deepEqual(ws.sent, ["start"]);
ui.finish.onclick();
ui.gpu.checked = ui.startMuted.checked = false;
ui.setup.onchange();
await ui.begin.onclick();
assert.equal(permissions, 3);
ws.emit("ready", {rate:16000});
const turnFailure = {failedTurn:true, message:"Astra 응답을 받지 못했어요."};
ws.emit("status",turnFailure);
assert.equal(ui.avatarStatus.textContent,turnFailure.message);
assert.equal(ui.practice.hidden,false);
mic(1200);
assert.deepEqual(ws.sent, ["start","pcm"]);
ws.emit("audio", {...audio,id:6});
assert.equal(ui.cut.hidden, false);
ui.cut.onclick();
assert.equal(ui.cut.hidden, true);
assert.equal(played[5].stopped, true);
ws.emit("interrupt", {ack:true});
ws.emit("audio", {...audio,id:7});
assert.equal(played.length, 6);
ws.emit("end");
ws.emit("audio", {...audio,id:8});
assert.equal(played.length, 7);
ws.emit("end");
played.at(-1).onended();
const caption = (role,text) => ws.emit("caption",{role,text});
const captions = () => [ui.user.textContent,ui.tutor.textContent];
// Rotation and citations can shrink captions without any new text arriving.
const panel = ui.captions;
Object.assign(panel,{clientHeight:143,scrollHeight:143,scrollTop:0});
panel.onscroll();
Object.assign(panel,{clientHeight:86,scrollHeight:139});
panel.resize();
assert.ok(panel.scrollTop >= 53);
panel.scrollTop = 8;
panel.onscroll();
panel.scrollHeight = 180;
panel.resize();
caption("tutor","Encore");
assert.equal(panel.scrollTop,8);
panel.scrollTop = 93.5;
panel.onscroll();
panel.scrollHeight = 208;
panel.resize();
assert.ok(panel.scrollTop >= 122);
ws.emit("interrupt");
// A reader already at the top gets no scroll event when the old reply vanishes.
Object.assign(panel,{clientHeight:86,scrollHeight:300,scrollTop:0});
panel.onscroll();
caption("tutor","Answer A");
assert.equal(panel.scrollTop,0);
ws.emit("end");
panel.scrollHeight = 86;
caption("tutor","New");
assert.equal(ui.tutor.textContent,"New");
panel.scrollHeight = 200;
caption("tutor"," answer");
assert.ok(panel.scrollTop >= 114);
panel.scrollTop = 0;
panel.onscroll();
panel.clientHeight = 200;
panel.resize();
panel.clientHeight = 86;
panel.resize();
assert.ok(panel.scrollTop >= 114);
panel.scrollTop = 0;
panel.onscroll();
ws.emit("end");
caption("tutor","Full replacement");
assert.ok(panel.scrollTop >= 114);
ws.emit("interrupt");
const received = [];
for (const order of [null, ["user","tutor"], ["tutor","user"]]) {
  caption("user","U1");
  caption("tutor","A1");
  ws.emit("audio",audio);
  ws.emit("end");
  if (order) {
    played.at(-1).onended();
    ws.emit("audio",audio);
    for (const role of order) caption(role,role === "user" ? "U2" : "A2");
  } else caption("tutor"," tail");
  received.push(captions());
  ws.emit("interrupt");
}
assert.deepEqual(received,[["U1","A1 tail"],["U2","A2"],["U2","A2"]]);
// A delayed input transcript can land before the first PCM and after turnComplete.
ws.emit("caption",{role:"user",text:"Une"});
ws.emit("caption",{role:"tutor",text:"C'est une "});
ws.emit("cue",{gesture:"two"});
ws.emit("caption",{role:"user",text:" pomme"});
ws.emit("caption",{role:"tutor",text:"pomme verte."});
ws.emit("audio",audio);
ws.emit("end");
ws.emit("caption",{role:"user",text:" ?"});
assert.equal(ui.user.textContent,"Une pomme ?");
assert.equal(ui.tutor.textContent,"C'est une pomme verte.");
played.at(-1).onended();
mic(2800); mic(2800); mic(2800);
ws.emit("caption",{role:"user",text:"Et ça ?"});
ws.emit("caption",{role:"tutor",text:"Une poire."});
assert.equal(ui.user.textContent,"Et ça ?");
assert.equal(ui.tutor.textContent,"Une poire.");
ws.emit("end");
mic(10); // A quiet learner can be understood even if the local VAD misses them.
ws.emit("caption",{role:"user",text:"Merci"});
ws.emit("caption",{role:"tutor",text:"De rien."});
assert.equal(ui.user.textContent,"Merci");
assert.equal(ui.tutor.textContent,"De rien.");
ws.emit("interrupt");
assert.equal(ui.user.textContent+ui.tutor.textContent,"");
ui.finish.onclick();

// Camera permission is independent of the microphone. A late grant must close the track.
ui.startMuted.checked = true;
let stopped = 0, capture, grant;
const video = {stop(){ stopped++; }};
const stream = {getTracks:() => [video], getVideoTracks:() => [video]};
browser.navigator.mediaDevices.getUserMedia = async options => {
  assert.equal(options.audio, false);
  assert.equal(options.video.facingMode, "user");
  return stream;
};
browser.setInterval = cb => { capture = cb; return 1; };
const canvas = {getContext:() => ({drawImage:noop}), toDataURL:() => "data:image/jpeg;base64,/9j/2Q=="};
browser.document.createElement = tag => tag === "canvas" ? canvas : {};
Object.assign(ui.selfView, {play:noop, readyState:2, videoWidth:1280, videoHeight:720});
await ui.begin.onclick();
assert.equal(ui.camera.disabled, true);
ws.emit("ready", {rate:24000});
ws.emit("snapshot");
assert.deepEqual(ws.sent, []);
await ui.camera.onclick();
assert.equal(ui.selfView.srcObject, stream);
assert.deepEqual(ws.sent, ["camera","video"]);
assert.deepEqual(ws.last, {type:"video", data:"/9j/2Q=="});
assert.equal(canvas.width, 480);
assert.equal(canvas.height, 270);
ws.bufferedAmount = 64000;
capture();
assert.equal(ws.sent.length, 2);
ws.bufferedAmount = 0;
capture();
assert.equal(ws.sent.length, 3);
video.onended();
capture();
assert.equal(ui.selfView.srcObject, null);
assert.equal(stopped, 1);
assert.deepEqual(ws.last, {type:"camera", enabled:false});
ws.emit("mode", {mode:"calm"});
ws.emit("mode", {mode:"unknown"});
frame();
assert.equal(mode, "calm");
assert.equal(ui.lessonMode.textContent, "자동 · 차분");
const links = [];
ui.sources.append = a => links.push(a);
ws.emit("sources", {links:[{url:"javascript:alert()"}, {url:"https://example.com/", title:"Test"}]});
assert.deepEqual(links.map(a => a.href), ["https://example.com/"]);
ui.finish.onclick();
assert.equal(ui.sources.hidden, true);

provider.value = "openai";
ui.startMuted.checked = false;
const videoOnly = browser.navigator.mediaDevices.getUserMedia;
browser.navigator.mediaDevices.getUserMedia = async options => options.video ? videoOnly(options) :
  {getTracks:() => [track], getAudioTracks:() => [track]};
await ui.begin.onclick();
assert.equal(ui.lessonMode.hidden, true);
ws.emit("ready", {rate:16000});
assert.equal(ui.camera.disabled, true);
await ui.camera.onclick();
assert.deepEqual(ws.sent, ["start"]);
mic(3200); mic(3200); mic(3200);
for (let i=0; i<18; i++) mic(0);
assert.ok(!ws.sent.includes("speech"));
assert.ok(!ws.sent.includes("pause"));
const reaction = {expression:"sympathetic", gesture:"none"};
ws.emit("cue", reaction);
frame();
assert.equal(cue.expression,"sympathetic");
ws.emit("audio", audio);
assert.equal(ui.cut.hidden, false);
assert.equal(ui.cutLabel.textContent, "말 끊기");
ui.cut.onclick();
assert.equal(ws.last.type, "interrupt");
assert.equal(ui.cut.hidden, true);
ws.emit("cue", reaction);
frame();
assert.equal(cue,null);
ws.emit("end");
await ui.talk.onclick();
ui.finish.onclick();
assert.equal(ws.sent.at(-1), "stop");

// Camera denial and cancellation on the Gemini video-capable path.
provider.value = "gemini";
ui.startMuted.checked = true;
await ui.begin.onclick();
ws.emit("ready", {rate:24000});
await ui.camera.onclick();
assert.equal(ws.last.type, "video");
await ui.camera.onclick();
capture();
assert.equal(ws.last.enabled, false);
browser.navigator.mediaDevices.getUserMedia = async () => { throw Error("Denied"); };
await ui.camera.onclick();
assert.equal(ui.practice.hidden, false);
assert.equal(ws.last.enabled, false);
browser.navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
const pendingCamera = ui.camera.onclick();
ui.finish.onclick();
grant(stream);
await pendingCamera;
assert.equal(stopped, 3);
assert.equal(ui.selfView.srcObject, null);
assert.equal(ws.sent.at(-1), "stop");
provider.value = "openai";

// A backgrounded lesson must never send stop or start a second GPU.
const visible = show => { browser.document.hidden = !show; events.visibilitychange(); };
const tick = () => new Promise(resolve => setImmediate(resolve));
ui.gpu.checked = ui.balance.checked = ui.startMuted.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
const first = ws, room = ws.url.searchParams.get("room");
assert.match(room, /^[a-f0-9-]{36}$/);
assert.equal(ws.url.searchParams.has("resume"), false);
browser.window.scrollY = 42;
visible(false);
events.pagehide();
assert.deepEqual(first.sent, ["detach"]);
visible(true);
events.pageshow();
await tick();
assert.notEqual(ws, first);
assert.equal(ws.url.searchParams.get("room"), room);
assert.equal(ws.url.searchParams.get("resume"), "1");
assert.equal(browser.window.scrollY, 42); // Reattaching keeps the learner's reading position.
first.onclose();
first.emit("error", {message:"stale"});
ws.emit("ready", {rate:24000, gpu:true});
assert.deepEqual(ws.sent, []);
let micStops = 0;
track.stop = () => micStops++;
browser.navigator.mediaDevices.getUserMedia = async options => options.video ? videoOnly(options) :
  {getTracks:() => [track], getAudioTracks:() => [track]};
await ui.talk.onclick();
// Slow mode must not lower the voice: the samples are stretched and then played
// at 1.0, rather than dropping playbackRate below 1 with the pitch.
const tone = btoa(Array.from({ length: 4800 }, (_, i) => {
  const v = Math.round(9000 * Math.sin(2 * Math.PI * 220 * i / 24000));
  return String.fromCharCode(v & 255, (v >> 8) & 255);
}).join(""));
const dry = played.length;
ui.speed.onclick();
for (let i = 0; i < 3; i++) ws.emit("audio", {data:tone, id:20 + i});
const slow = played.slice(dry);
assert.ok(slow.length, "slow mode schedules audio");
assert.equal(slow.every(src => src.playbackRate.value === 1), true);
assert.equal(slow.every(src => src.buffer.stretch === true), true);
const stretched = slow.reduce((n, src) => n + src.buffer.length, 0);
assert.ok(stretched > 14400 * 1.2 && stretched < 14400 * 1.34, "stretched " + stretched);
assert.ok(slow.some(src => src.buffer.getChannelData(0).some(v => v !== 0)), "tone survived");
// A reply boundary starts a fresh waveform; the next packet is not slowed again.
ws.emit("end", {});
assert.equal(ws.url.searchParams.get("room"), room);
ui.speed.onclick();
assert.equal(ui.speed.textContent, "1.0×");
await ui.camera.onclick();
ws.emit("audio", {...audio,id:9});
visible(false);
assert.equal(micStops, 1);
assert.equal(ui.selfView.srcObject, null);
assert.equal(ws.sent.at(-1), "detach");
assert.equal(played.at(-1).stopped, true);
visible(true);
await tick();
ws.emit("ready", {rate:24000, gpu:true});
await tick();
assert.deepEqual(ws.sent, ["start"]);
await ui.talk.onclick();
let retry, retryMs;
browser.setTimeout = (fn, ms) => { retry = fn; retryMs = ms; };
ws.readyState = 3;
ws.onclose();
retry();
await tick();
assert.equal(ws.url.searchParams.get("room"), room);
assert.equal(ws.url.searchParams.get("resume"), "1");
ws.emit("ready", {rate:24000, gpu:true});
assert.deepEqual(ws.sent, []);
ws.readyState = 3;
ws.onclose();
const requests = [];
browser.fetch = async (url, options) => { requests.push([url, options]); return {ok:true}; };
ui.finish.onclick();
assert.equal(requests[0][0], "/api/live/stop?room=" + room);
assert.equal(requests[0][1].method, "POST");
assert.equal(requests[0][1].keepalive, true);
assert.equal(storage.size, 0);

// A reload waits until visible, even if only the server has the renewed Google grant.
storage.set("camille.room", JSON.stringify({room, provider:"openai"}));
visible(false);
browser.fetch = async () => ({ok:true, json:async () => ({owner:true, openai:true, colab:true, linked:false})});
browser.AudioContext = class extends AudioContext {
  state = "suspended";
  resume() { if (this.gesture) this.state = "running"; }
};
const old = ws;
await vm.runInContext("loadOptions()", browser);
assert.equal(ws, old);
assert.equal(ui.gpu.checked, true);
assert.equal(ui.gpu.disabled, false);
assert.equal(ui.begin.disabled, true);
visible(true);
assert.equal(ws.url.searchParams.get("room"), room);
assert.equal(ws.url.searchParams.get("resume"), "1");
ws.emit("ready", {rate:24000, gpu:true});
assert.equal(ui.talk.textContent, "소리 켜기");
ctx.gesture = true;
await ui.talk.onclick();
assert.equal(ui.talk.textContent, "마이크 켜기");
assert.deepEqual(ws.sent, []);
for (let i=0; i<3; i++) {
  const previous = ws;
  retry = undefined;
  ws.onclose();
  assert.ok(retry);
  retry();
  assert.notEqual(ws, previous);
  assert.equal(ws.url.searchParams.get("resume"), "1");
}
retry = undefined;
retryMs = undefined;
ws.onclose();
// Out of fast passes the room is still held for ten minutes, so it keeps trying
// on its own instead of leaving the learner with a button to notice.
assert.equal(typeof retry, "function");
assert.equal(retryMs, 60000);
assert.match(ui.status.textContent, /1분마다 다시 시도/);
assert.equal(ui.talk.textContent, "다시 연결");
assert.equal(ui.talk.disabled, false);
await ui.talk.onclick();
assert.equal(ws.url.searchParams.get("room"), room);
// Once the ten-minute window closes the server answers every resume with 410,
// which a failed socket handshake cannot report, so the page stops itself
// rather than retrying a room that is gone. Finishing a live lesson (the stop
// message, the room POST and its storage cleanup) is covered above.
retry = undefined;
retryMs = undefined;
vm.runInContext("active.since = Date.now() - 11 * 60000; active.attempts = 3", browser);
ws.onclose();
assert.equal(retry, undefined);
assert.match(ui.status.textContent, /만료/);

// A restored GPU choice must never start a basic call without an explicit opt-out.
const ended = ws;
ui.balance.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
assert.equal(ws, ended);
assert.match(ui.gpuNote.textContent, /정밀 립싱크를 꺼/);
ui.gpu.checked = false;
ui.setup.onchange();
assert.equal(ui.begin.disabled, false);
assert.equal(ui.gpu.disabled, true);

// A missing saved provider cannot fall through to a different available model.
storage.set("camille.room", JSON.stringify({room, provider:"gemini"}));
await vm.runInContext("loadOptions()", browser);
assert.match(ui.status.textContent, /Gemini.*새로고침/);
assert.equal(ui.finishSaved.hidden, false);
assert.equal(ui.diagnostics.hidden, false);
assert.equal(ui.begin.disabled, true);
visible(false); visible(true); events.pageshow();
assert.equal(ws, ended);
assert.equal(storage.size, 1);
let stoppedRoom;
browser.fetch = async (url, options) => { stoppedRoom = [url,options.method]; return {ok:true}; };
ui.finishSaved.onclick();
assert.deepEqual(stoppedRoom, ["/api/live/stop?room=" + room, "POST"]);
assert.equal(storage.size, 0);
assert.equal(ui.finishSaved.hidden, true);
assert.equal(ui.begin.disabled, false);

// A superseded mobile tab must not compete with the new tab or send a stop.
browser.fetch = async () => ({ok:true, json:async () => ({owner:true, openai:true, colab:true, linked:true})});
await vm.runInContext("loadOptions()", browser);
browser.fetch = async (url, options) => { requests.push([url, options]); return {status:410, ok:false}; };
ui.gpu.checked = ui.balance.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
ws.readyState = 3;
retry = undefined;
ws.onclose({code:4001});
assert.equal(retry, undefined);
assert.equal(requests.length, 1);
assert.equal(storage.size, 0);

// A stop POST can arrive before the browser completes the initial upgrade.
ui.balance.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
ws.readyState = WebSocket.CONNECTING;
ui.finish.onclick();
assert.equal(requests[1][0], "/api/live/stop?room=" + ws.url.searchParams.get("room"));
ws.readyState = WebSocket.OPEN;
ws.onopen();
await tick();
assert.deepEqual(ws.sent, ["stop"]);
assert.equal(ui.status.textContent, "연습을 마쳤어요.");
assert.equal(ui.selfView.srcObject, null);

assert.equal(ui.diagnostics.hidden, false);
const calls = [];
browser.fetch = async (url, options) => {
  calls.push([url, options.cache]);
  return {ok:true, json:async () => ({
    busy:true, hasLease:true, phase:"renderer", returnBy:Date.now()+300000, alarm:Date.now()+300000,
    recent:[{at:1, event:"lesson.detach"}, {at:2, event:"private"}],
  })};
};
await ui.diagnostics.ontoggle();
assert.equal(calls.length, 0);
ui.diagnostics.open = true;
await ui.diagnostics.ontoggle();
assert.deepEqual(calls, [["/api/diagnostics","no-store"]]);
assert.match(ui.connectionState.textContent, /얼굴.*복귀/);
assert.match(ui.connectionEvents.textContent, /연결 대기/);
assert.doesNotMatch(ui.connectionEvents.textContent, /private/);
browser.fetch = async () => ({ok:false, status:401});
await ui.refreshStatus.onclick();
assert.equal(ui.connectionEvents.textContent, "");
assert.match(ui.connectionState.textContent, /로그인/);

// Short acknowledgments soften the tutor without clearing the reply.
browser.AudioContext = AudioContext;
ui.startMuted.checked = false;
for (provider.value of ["gemini", "openai"]) {
  ui.gpu.checked = ui.balance.checked = true;
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("ready",{gpu:true, rate:provider.value === "openai" ? 16000 : 24000});
  await tick();
  const packets = (n,v) => { for (let i=0; i<n; i++) mic(v); };
  packets(20, 3800);
  packets(26, 0);
  ws.sent.length = 0;
  ws.emit("audio", {...audio,id:1});
  const reply = played.at(-1);
  ctx.currentTime = reply.at + .14;
  ws.emit("frames",{id:1, fps:25, frames:[btoa("a"), btoa("b")]});
  browser.fetch = async () => ({ok:true, json:async () => ({busy:true, phase:"ready", recent:[]})});
  ui.diagnostics.open = true;
  await ui.diagnostics.ontoggle();
  assert.match(ui.connectionState.textContent, /120ms.*1\/2/);
  packets(4,2300);
  assert.ok(ctx.level > 0 && ctx.level < 1);
  packets(3,0);
  assert.equal(ctx.level,1);
  assert.ok(!reply.stopped);
  assert.deepEqual(ws.sent, Array(7).fill("pcm"));
  packets(3,2600);
  mic(0);
  packets(2,2600);
  assert.ok(reply.stopped);
  // A barge-in fades the tail instead of chopping it, then restores the gain.
  assert.equal(ctx.level,0);
  const fade = ctx.gainAt.slice(-2);
  assert.deepEqual(fade[0], [0, ctx.currentTime]);
  assert.equal(fade[1][0], 1);
  assert.ok(fade[1][1] > ctx.currentTime);
  assert.equal(ws.sent.at(-1),"interrupt");
  assert.equal(ws.sent.filter(e => e === "speech").length,0);
  packets(26,0);
  ctx.currentTime += .4;
  ws.emit("end");
  ws.emit("audio", {...audio,id:2});
  packets(3,6300);
  assert.ok(played.at(-1).stopped);
  assert.equal(ws.sent.at(-1),"interrupt");
  packets(26,0);
  ctx.currentTime += .4;
  ws.emit("end");
  ws.emit("audio",{...audio,id:3});
  packets(3,2200);
  assert.ok(ctx.level < 1);
  ui.cut.onclick();
  assert.ok(played.at(-1).stopped);
  assert.equal(ctx.level,0);
  assert.equal(ws.sent.at(-1),"interrupt");
  // Stopping queued audio after end must not interrupt the following turn.
  ws.emit("end");
  packets(3,0);
  ws.emit("audio",audio);
  ws.emit("end");
  const queued = played.at(-1);
  packets(3,6300);
  assert.ok(queued.stopped);
  assert.equal(ws.sent.at(-1),"pcm");
  ws.emit("caption",{role:"tutor",text:"Bonjour"});
  ws.emit("audio",audio);
  assert.notEqual(played.at(-1),queued);
  assert.equal(ui.tutor.textContent,"Bonjour");
  played.at(-1).onended();
  // A learner's syllables can be separated by 80 ms gaps. Keep the onset in the 8-packet pre-roll.
  ws.emit("end");
  packets(20,3800);
  packets(26,0);
  ctx.currentTime += .4;
  ws.sent.length = 0;
  ws.emit("audio",{data:btoa("\0".repeat(4 * 16000 * 2)),id:4});
  packets(4,2600);
  packets(2,0);
  assert.ok(!played.at(-1).stopped);
  packets(5,2600);
  packets(2,0);
  packets(5,2600);
  packets(26,0);
  assert.ok(played.at(-1).stopped);
  assert.equal(ws.sent.filter(e => e === "pcm").length,44);
  assert.deepEqual(ws.sent.filter(e => e !== "pcm"),["interrupt"]);
  assert.equal(ws.sent.indexOf("interrupt"),8);
  // A multi-sentence answer can pause after the last queued buffer.
  ctx.currentTime += .4;
  ws.emit("end");
  ws.emit("audio",audio);
  played.at(-1).onended();
  assert.equal(ui.cut.hidden,false);
  ui.cut.onclick();
  assert.equal(ws.sent.at(-1),"interrupt");
  assert.equal(ui.cut.hidden,true);
  const count = played.length;
  ws.emit("audio",audio);
  assert.equal(played.length,count);
  ws.emit("end");
  ws.emit("audio",audio);
  played.at(-1).onended();
  packets(3,6300);
  assert.equal(ws.sent.at(-1),"interrupt");
  ui.finish.onclick();
}

// A paid check is a single foreground turn. A file selection alone cannot send anything.
assert.equal(ui.saveReply.href,undefined);
ui.replyAudio.pause = ui.replyAudio.load = noop;
ui.replyAudio.removeAttribute = ui.saveReply.removeAttribute = function(key) { delete this[key]; };
const wav = Buffer.alloc(44 + 4 * 1280);
wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4); wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16,16); wav.writeUInt16LE(1,20); wav.writeUInt16LE(1,22);
wav.writeUInt32LE(16000,24); wav.writeUInt32LE(32000,28); wav.writeUInt16LE(2,32);
wav.writeUInt16LE(16,34); wav.write("data",36); wav.writeUInt32LE(wav.length - 44,40);
wav.fill(16,44);
const sample = {size:wav.length, arrayBuffer:async () => wav.buffer};
const select = (file = sample) => {
  ui.diagnostics.open = true;
  ui.sample.files = [file];
  ui.sample.onchange();
};
let packet, limit, captures = 0;
browser.navigator.mediaDevices.getUserMedia = () => { captures++; throw Error(); };
browser.setInterval = (cb, ms) => { if (ms === 40) packet = cb; return 1; };
browser.setTimeout = (cb, ms) => { if (ms === 45000) limit = cb; return 1; };
canvas.getContext = () => ({fillRect:noop, arc:noop, fill:noop});
const previousSocket = ws;
ui.gpu.checked = true;
ui.balance.checked = true;
// Restoring a checked but unavailable input may not fire a change event.
for (const option of [provider, ui.gpu]) {
  select();
  assert.equal(ui.begin.disabled, false);
  assert.equal(ui.check.disabled, false);
  option.disabled = true;
  await ui.begin.onclick();
  assert.equal(ws, previousSocket);
  assert.equal(ui.begin.disabled, true);
  assert.equal(ui.check.disabled, true);
  await ui.check.onclick();
  assert.equal(ws, previousSocket);
  option.disabled = false;
}
ui.balance.checked = false;
select();
await ui.check.onclick();
assert.equal(ws,previousSocket);
ui.balance.checked = true;
select({size:2, arrayBuffer:async () => new ArrayBuffer(2)});
await ui.check.onclick();
assert.match(ui.qualityResult.textContent, /WAV/);
assert.equal(ws,previousSocket);
vm.runInContext("scene.update = state => state.pose?.[0] === 98", browser);
let elapsed = 0;
browser.performance = {now:() => elapsed};
for (provider.value of ["gemini","openai"]) {
  const gpt = provider.value === "openai";
  ui.balance.checked = true;
  const before = ws;
  select();
  assert.equal(ws,before);
  await ui.check.onclick();
  assert.equal(ws.url.searchParams.get("gpu"),"1");
  assert.equal(ws.url.searchParams.get("provider"),provider.value);
  assert.equal(ws.url.searchParams.has("room"),false);
  assert.equal(storage.size,0);
  ws.emit("ready",{gpu:true, rate:16000});
  await ui.talk.onclick();
  await ui.camera.onclick();
  assert.equal(ui.talk.disabled,true);
  assert.equal(ui.camera.disabled,true);
  // A completed greeting is not the answer, even when there is no interrupt event.
  ws.emit("cue",{gesture:"two", expression:"nod"});
  ws.emit("caption",{role:"tutor", text:"Salut"});
  ws.emit("audio",{...audio,id:7});
  ws.emit("frames",{id:7,fps:25,frames:[btoa("b")]});
  ctx.currentTime = played.at(-1).at;
  frame();
  ws.emit("end");
  played.at(-1).onended();
  if (provider.value === "gemini") ws.emit("interrupt");
  for (let i=0; i<42; i++) {
    elapsed += 40;
    if (gpt) ctx.currentTime += .04;
    packet();
    if (i===3) assert.equal(ui.tutor.textContent,"");
    if (i===26 && provider.value === "openai") {
      // An interrupted reply after the prompt must also lose its completed chunks.
      ws.emit("cue",{gesture:"three", expression:"curious"});
      ws.emit("caption",{role:"tutor",text:"Pardon"});
      ws.emit("audio",{data:btoa("\xff\x7f"),id:8});
      played.at(-1).onended();
      ws.emit("interrupt");
    }
  }
  assert.deepEqual(ws.sent.slice(0, gpt ? 2 : 4), gpt ? ["start","pcm"] : ["start","camera","video","pcm"]);
  assert.equal(ws.sent.filter(t => t === "pcm").length,40);
  assert.equal(ws.sent.includes("pause"),false);
  assert.equal(ws.sent.at(-1),"end");
  ws.emit("cue",{gesture:"none",expression:"neutral"});
  ws.emit("cue",{gesture:"unexpected",expression:"unexpected"});
  ws.emit("cue",{gesture:"none",expression:"smile"});
  ws.emit("caption",{role:"tutor",text:"Bon"});
  ws.emit("cue",{gesture:"wave"});
  if (provider.value === "gemini") ws.emit("caption",{role:"user",text:"Salut"});
  ws.emit("caption",{role:"tutor",text:"jour"});
  // A slow audio clock must not hide a long wait. A frozen one can also
  // queue a quiet packet before the first audible syllable.
  elapsed += gpt ? 5921 : 80;
  ws.emit("cue",{gesture:"none",expression:"smile"});
  if (gpt) ctx.currentTime += 3.421;
  else ws.emit("audio",{data:btoa("\x8c\0".repeat(1920)),id:0});
  const leading = gpt ? null : played.at(-1);
  const pcm = (gpt ? "" : "\0".repeat(320)) + "\0\x80\xff\x7f" + "\0".repeat(19196);
  ws.emit("audio",{data:btoa(pcm),id:1});
  const answer = played.at(-1);
  ctx.currentTime = answer.at + .14;
  ws.emit("frames",{id:1,fps:25,frames:[btoa("a"),btoa("b")]});
  frame(); frame();
  ws.emit("end");
  assert.equal(ui.qualityResult.textContent,"");
  assert.equal(ui.saveReply.href,undefined);
  answer.onended();
  if (leading) {
    assert.equal(ui.saveReply.href,undefined);
    leading.onended(); // callbacks need not run in playout order
  }
  assert.match(ui.qualityResult.textContent, gpt
    ? /GPT-Live-1\.2 · 음성 전용.*Bonjour.*wave.*재생 완료 분량 0\.(60|73)초.*스피커 출력 지연 제외.*고유 프레임 1.*수신 2.*지연 1/s
    : /보낸 도형 .*(원|정사각형).*Bonjour.*wave.*재생 완료 분량 0\.(60|73)초.*스피커 출력 지연 제외.*고유 프레임 1.*수신 2.*지연 1/s);
  assert.match(ui.qualityResult.textContent, gpt
    ? /마지막 음성 감지 → 첫 답변 음성 수신 7441ms · 재생 시작 예상 7661ms.*1440ms 후 입력 종료 신호 전송 · 전송 6001ms 후 수신 · 재생 대기 220ms.*오디오 시계 2500ms 느림/s
    : /마지막 음성 감지 → 첫 답변 음성 수신 1600ms · 재생 시작 예상 1950ms.*1440ms 후 입력 종료 신호 전송 · 전송 160ms 후 수신 · 재생 대기 350ms.*오디오 시계 1600ms 느림/s);
  assert.equal(ui.qualityResult.textContent.split("\n").find(line => line.startsWith("표정 신호")),
    "표정 신호 · smile (첫 답변 음성 수신 " + (gpt ? 5921 : 80) + "ms 전)");
  assert.doesNotMatch(ui.qualityResult.textContent,/Salut|Pardon|two|three|unexpected|sympathetic|nod|curious|neutral/);
  assert.equal(ws.sent.at(-1),"stop");
  const url = ui.saveReply.href;
  assert.equal(ui.replyAudio.src,url);
  assert.equal(ui.checkReply.hidden,false);
  assert.ok(!ui.saveReply.download);
  ui.saveReply.onclick();
  assert.match(ui.saveReply.download,/^camille-reply-\d{13}\.wav$/);
  const reply = Buffer.from(await resolveObjectURL(url).arrayBuffer());
  const expected = Buffer.from((gpt ? "" : "\x8c\0".repeat(1920)) + pcm,"latin1");
  assert.equal(reply.length,44+expected.length);
  assert.equal(reply.toString("ascii",0,4),"RIFF");
  assert.equal(reply.readUInt32LE(24),16000);
  assert.equal(reply.readUInt32LE(40),expected.length);
  assert.deepEqual(reply.subarray(44),expected);
  visible(false);
  assert.equal(ui.checkReply.hidden,true);
  assert.equal(ui.replyAudio.src,undefined);
  assert.equal(ui.saveReply.href,undefined);
  assert.equal(resolveObjectURL(url),undefined);
  assert.equal(ui.qualityResult.textContent,"");
  visible(true);
}
// Gemini may answer before the synthetic silence tail has finished.
provider.value = "gemini";
ui.gpu.checked = false;
select();
await ui.check.onclick();
ws.emit("ready",{gpu:false,rate:24000});
for (let i=0; i<40; i++) {
  elapsed += 40;
  ctx.currentTime += .04;
  packet();
  if (i===23) {
    ws.emit("audio",{data:btoa("\xff\x7f".repeat(2400))});
    ws.emit("end");
  }
  if (i===25) ws.emit("cue",{gesture:"none",expression:"amused"});
  if (i===27) played.at(-1).onended();
}
assert.match(ui.qualityResult.textContent,/첫 답변 음성 수신 800ms · 재생 시작 예상 860ms.*1440ms 후 입력 종료 신호 전송 · 전송 640ms 전 수신 · 재생 대기 60ms/s);
assert.doesNotMatch(ui.qualityResult.textContent,/오디오 시계/);
assert.match(ui.qualityResult.textContent,/표정 신호 · amused \(첫 답변 음성 수신 80ms 후\)/);
provider.value = "openai";
ui.gpu.checked = true;
browser.performance = performance;
// 46 matched poses, two 160 ms batches arrive late. Only two paint callbacks
// during playback. Each loss has exactly one reason, including the pending tail.
ui.balance.checked = true;
select();
await ui.check.onclick();
ws.emit("ready",{gpu:true, rate:16000});
for (let i=0; i<40; i++) packet();
const firstChunk = played.length;
const batch = id => ws.emit("frames",{id,fps:25,frames:Array(id===12 ? 2 : 4).fill(btoa("b"))});
for (let id=1; id<=12; id++) {
  ws.emit("audio",{id,data:btoa("\0".repeat(id===12 ? 2560 : 5120))});
  if (id!==2 && id!==3) batch(id);
}
const start = played[firstChunk].at;
ctx.currentTime = start + .03;
frame();
ctx.currentTime = start + .65;
batch(2); batch(3);
ctx.currentTime = start + 1.03;
frame();
ws.emit("end");
ctx.currentTime = start + 1.84;
for (const src of played.slice(firstChunk)) src.onended();
assert.match(ui.qualityResult.textContent,/고유 프레임 2.*수신 46.*지연 8.*만료 14.*병합 2.*미표시 0.*종료 20.*간격 1000ms/s);
// A visible tab can receive no rAF while the audio clock advances normally.
// Recover through that gap, yield to rAF, and cancel on source drain or detach.
{
  const {setTimeout,clearTimeout} = browser;
  let wake, delay, draws = 0;
  browser.setTimeout = (cb, ms) => {
    if (ms<=250) { wake = cb; delay = ms; }
    return cb;
  };
  const fire = () => { const timer = wake; wake = undefined; timer(); };
  browser.clearTimeout = cb => { if (wake===cb) wake = undefined; };
  browser.submitPose = state => {
    if (!state.pose || state.heldPose) return;
    draws++;
    return true;
  };
  vm.runInContext("scene.update = submitPose",browser);
  ui.balance.checked = true;
  select();
  await ui.check.onclick();
  ws.emit("ready",{gpu:true,rate:16000});
  for (let i=0; i<40; i++) packet();
  ws.emit("audio",{...audio,id:1});
  batch(1);
  const src = played.at(-1);
  ctx.currentTime = src.at;
  ctx.state = "suspended";
  fire();
  assert.equal(wake,undefined);
  ctx.state = "running";
  ctx.onstatechange();
  ctx.currentTime += .041;
  wake();
  assert.equal(draws,2);
  frame(); // One isolated callback should not suppress the watchdog.
  ctx.currentTime += .04;
  fire();
  assert.equal(draws,3);
  ctx.currentTime += .01;
  frame();
  ctx.currentTime += .04;
  wake();
  assert.equal(draws,3); // rAF recovered, no racing timer draw.
  ws.emit("end");
  src.onended();
  assert.equal(wake,undefined);
  assert.match(ui.qualityResult.textContent,/고유 프레임 3.*수신 4.*종료 1.*보조 렌더 3/s);
  ui.balance.checked = true;
  ui.startMuted.checked = true;
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("ready",{gpu:true,rate:16000});
  ws.emit("audio",{...audio,id:1});
  batch(1);
  ctx.currentTime = played.at(-1).at;
  ctx.state = "interrupted";
  fire();
  assert.equal(wake,undefined);
  ctx.state = "running";
  ctx.onstatechange();
  assert.equal(draws,4); // applies to normal lessons, too.
  fire(); // frozen clock, even though state is running
  assert.ok(delay>=200);
  ctx.currentTime += .6;
  fire(); // audio drained, onended event still pending
  assert.ok(delay>=200);
  ctx.state = "suspended";
  fire();
  ws.emit("interrupt");
  ctx.state = "running";
  ctx.onstatechange();
  assert.equal(wake,undefined);
  ws.emit("audio",{...audio,id:2});
  const pending = wake;
  visible(false);
  assert.equal(wake,undefined);
  pending();
  assert.equal(draws,4);
  ui.finish.onclick();
  visible(true);
  // A real cue can arrive before PCM. Cover the movement during that wait
  // and the GPU lead without consuming the first future mouth pose.
  const media = browser.matchMedia;
  const primed = [];
  browser.submitPose = state => { primed.push(state); return !!state.pose; };
  vm.runInContext("scene.update = submitPose",browser);
  ui.balance.checked = true;
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("ready",{gpu:true,rate:16000});
  browser.matchMedia = () => ({matches:true});
  ws.emit("cue",{gesture:"two"});
  assert.equal(wake,undefined);
  browser.matchMedia = media;
  ws.emit("cue",{gesture:"two"});
  ctx.currentTime=.08;
  fire();
  assert.equal(primed[0].cue.gesture,"two");
  assert.equal(primed[0].speaking,false);
  ctx.currentTime=.65;
  ws.emit("audio",{...audio,id:3});
  batch(3);
  assert.ok(delay<80);
  ctx.currentTime=.7;
  fire();
  assert.equal(primed.length,2);
  assert.equal(primed[1].pose,undefined);
  ctx.currentTime=played.at(-1).at;
  fire();
  assert.equal(primed[2].pose[0],98);
  ws.emit("interrupt");
  assert.equal(wake,undefined);
  ui.finish.onclick();
  // No rAF during the pre-voice reaction. A quiet packet cannot end the
  // hold. The first voiced buffer shortens it once, even after a gap.
  const clock = browser.performance;
  let ms = 0;
  browser.performance = {now:() => ms};
  for (const lead of [848,1601,null]) {
    provider.value = lead===848 ? "gemini" : "openai";
    ms=0;
    ui.balance.checked=true;
    ui.setup.onchange();
    await ui.begin.onclick();
    ws.emit("ready",{gpu:true,rate:16000});
    ws.emit("cue",{expression:"smile",gesture:"none"});
    const advance = t => { ms=t; ctx.currentTime=t/1000; fire(); };
    advance(100);
    const signal=primed.at(-1).cue;
    assert.equal(signal.at,0);
    assert.equal(signal.until,2200);
    if (lead===null) {
      advance(1700);
      assert.equal(primed.at(-1).cue,signal);
      advance(2860);
      assert.equal(typeof wake,"function");
      advance(3240);
      assert.equal(wake,undefined);
    } else {
      advance(lead-120);
      ws.emit("audio",{data:btoa("\0".repeat(3840))});
      assert.equal(signal.until,2200);
      advance(lead);
      ws.emit("audio",{data:btoa("\xff\x7f".repeat(1600))});
      assert.ok(Math.abs(signal.until-(lead+220+320))<1);
      advance(lead+260);
      assert.equal(primed.at(-1).cue,signal);
      for (const source of played.slice(-2)) source.onended();
      assert.equal(typeof wake,"function");
      ws.emit("interrupt");
      assert.equal(wake,undefined);
    }
    ui.finish.onclick();
  }
  browser.performance=clock;
  // Basic (non-GPU) speech needs the same fallback when rAF stalls.
  ui.gpu.checked=false;
  let basicDraws=0;
  browser.submitPose=()=>{basicDraws++;return false};
  vm.runInContext("scene.update = submitPose",browser);
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("ready",{gpu:false,rate:16000});
  ws.emit("audio",audio);
  const basic=played.at(-1);
  assert.equal(basic.at,.06);
  ctx.currentTime=.06;
  frame();
  ctx.currentTime=.09;
  assert.equal(typeof wake,"function");
  fire();
  assert.equal(basicDraws,1); // normal paint callbacks win
  ctx.currentTime=.15;
  fire();
  assert.equal(basicDraws,2);
  assert.ok(delay>=40);
  basic.onended();
  assert.equal(wake,undefined);
  ui.finish.onclick();
  ui.gpu.checked=true;
  browser.setTimeout = setTimeout;
  browser.clearTimeout = clearTimeout;
}
for (const shutdown of [() => visible(false), () => limit(), () => ws.onclose()]) {
  ui.balance.checked = true;
  select();
  await ui.check.onclick();
  const before = ws;
  ws.emit("ready",{gpu:true, rate:16000});
  shutdown();
  packet();
  visible(true);
  assert.equal(ws,before);
  assert.equal(ws.sent.at(-1),"stop");
  assert.equal(storage.size,0);
}
ui.gpu.checked = false;
// Keep at most a complete ten-second synthetic reply, even across multiple packets.
provider.value = "gemini";
for (const extra of [0,1]) {
  select();
  await ui.check.onclick();
  ws.emit("ready",{gpu:false, rate:24000});
  for (let i=0; i<40; i++) packet();
  for (const n of [120000,120000+extra]) {
    ws.emit("audio",{data:btoa("\0".repeat(n*2))});
    played.at(-1).onended();
    assert.equal(ui.qualityResult.textContent,"");
    assert.equal(ui.cut.hidden,true);
  }
  ws.emit("end");
  const url = ui.saveReply.href;
  assert.match(ui.qualityResult.textContent,/답변 음성을 감지하지 못해/);
  assert.doesNotMatch(ui.qualityResult.textContent,/재생 시작 예상/);
  if (extra) assert.equal(url,undefined);
  else {
    const reply = Buffer.from(await resolveObjectURL(url).arrayBuffer());
    assert.equal(reply.length,480044);
    assert.equal(reply.readUInt32LE(24),24000);
    ui.diagnostics.open = false;
    await ui.diagnostics.ontoggle();
    assert.equal(resolveObjectURL(url),undefined);
  }
}
provider.value = "openai";
// A paid one-shot check cannot wait for another learner turn after a failed response.
// An early reaction before the learner resumes must not survive as evidence.
const resumed = Buffer.concat([wav,Buffer.alloc(24 * 1280),wav.subarray(44)]);
resumed.writeUInt32LE(resumed.length - 8,4);
resumed.writeUInt32LE(resumed.length - 44,40);
select({size:resumed.length,arrayBuffer:async () => resumed.buffer});
await ui.check.onclick();
const failedCheck = ws;
ws.emit("ready",{gpu:false, rate:16000});
for (let i=0; i<28; i++) packet();
ws.emit("cue",{gesture:"none",expression:"smile"});
for (let i=0; i<40; i++) packet();
ws.emit("status",{message:"음성 연결 중"});
assert.equal(ws.sent.at(-1),"end");
ws.emit("status",turnFailure);
assert.equal(ws.sent.at(-1),"stop");
assert.equal(ui.practice.hidden,true);
assert.equal(ui.diagnostics.open,true);
ws.emit("end");
ws.onclose();
limit();
packet();
assert.equal(ws,failedCheck);
assert.equal(ws.sent.filter(t => t==="stop").length,1);
assert.match(ui.qualityResult.textContent,/^점검 실패 · Astra 응답을 받지 못했어요\./);
assert.match(ui.qualityResult.textContent,/표정 신호 · 없음/);
assert.equal(ui.saveReply.href,undefined);
assert.doesNotMatch(ui.qualityResult.textContent,/재생 예약|제한 시간|마쳤어요/);
// Only a one-shot, explicitly opted-in synthetic answer may be recorded.
{
  const recordings = [], tracks = [];
  const track = kind => {
    const t = {kind,stop(){this.stopped=true}};
    tracks.push(t);
    return t;
  };
  let requested=0;
  browser.CanvasCaptureMediaStreamTrack=class {requestFrame(){requested++}};
  ui.camille3d.captureStream = rate => {
    assert.equal(rate,0);
    return {getVideoTracks:()=>[Object.assign(track("avatar"),{requestFrame(){requested++}})]};
  };
  ui.saveClip.removeAttribute = ui.saveReply.removeAttribute;
  AudioContext.prototype.createMediaStreamDestination = () => ({stream:{getAudioTracks:()=>[track('reply')]}});
  browser.MediaStream = class { constructor(items){this.items=items} };
  browser.MediaRecorder = class {
    static isTypeSupported(type){return type==="video/webm;codecs=vp8,opus"}
    state = "inactive";
    constructor(stream,{mimeType}) {
      assert.deepEqual(Array.from(stream.items,t=>t.kind),["avatar","reply"]);
      this.mimeType=mimeType;
      recordings.push(this);
    }
    start(){this.state="recording"}
    stop(){this.state="inactive"}
    flush(){
      this.ondataavailable?.({data:new Blob(["clip"])});
      this.onstop?.();
    }
  };
  const probe=async(enabled=true)=>{
    select();
    ui.makeClip.checked=enabled;
    await ui.check.onclick();
    ws.emit("ready",{gpu:false,rate:16000});
    assert.equal(ui.makeClip.checked,false);
    const rec = recordings.at(-1);
    if(enabled) {
      ws.emit("audio",audio);
      assert.equal(rec.state,"inactive"); // no greeting
      assert.equal(played.at(-1).output.stream,undefined);
      played.at(-1).onended();
      ws.emit("end");
    }
    for(let i=0;i<40;i++)packet();
    const at=ctx.currentTime;
    ws.emit("audio",{data:btoa("\xff\x7f".repeat(3200))});
    assert.equal(played.at(-1).at,at+.06);
    if (enabled) {
      assert.equal(rec.state,"recording");
      assert.ok(played.at(-1).output.stream);
    }
    return rec;
  };
  const finish=()=>{ws.emit("end");played.at(-1).onended()};
  await probe(false);
  finish();
  assert.equal(tracks.length,0);
  const rec=await probe();
  vm.runInContext("scene.update = () => undefined",browser);
  frame();
  assert.equal(requested,0);
  vm.runInContext("scene.update = () => false",browser);
  frame();
  assert.equal(requested,1);
  finish();
  assert.equal(rec.state,"inactive");
  assert.equal(ui.saveClip.href,undefined);
  rec.flush();
  const clip=ui.saveClip.href;
  assert.ok(resolveObjectURL(clip).type.startsWith("video/webm"));
  assert.ok(resolveObjectURL(ui.saveReply.href));
  ui.saveClip.onclick();
  assert.match(ui.saveClip.download,/^camille-reply-\d{13}\.webm$/);
  const stale=await probe();
  assert.equal(resolveObjectURL(clip),undefined);
  finish();
  ui.makeClip.checked=true;
  ui.startMuted.checked=true;
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("ready",{gpu:false,rate:16000});
  ws.emit("audio",audio);
  stale.flush();
  assert.equal(recordings.length,2);
  assert.equal(ui.saveClip.href,undefined);
  ui.finish.onclick();
  // Opt-in synthetic clips include the gesture before the spoken answer.
  // A cue alone, an interruption, or a failed turn never publishes a clip.
  for (const event of ["audio","interrupt","error"]) {
    select();
    ui.makeClip.checked=true;
    await ui.check.onclick();
    ws.emit("ready",{gpu:false,rate:16000});
    const r = recordings.at(-1);
    ws.emit("cue",{gesture:"wave"});
    assert.equal(r.state,"inactive");
    for(let i=0;i<40;i++)packet();
    ws.emit("cue",{gesture:"two"});
    assert.equal(r.state,"recording");
    ws.emit(event,audio);
    if(event==="audio") finish();
    r.flush();
    assert.equal(r.state,"inactive");
    assert.equal(!!ui.saveClip.href,event==="audio");
    ui.finish.onclick();
  }
  for (const cancel of [()=>ws.emit("interrupt"),()=>visible(false),()=>limit(),r=>r.onerror(),r=>r.ondataavailable({data:{size:9e6}})]) {
    const r=await probe();
    cancel(r);
    r.flush();
    assert.equal(r.state,"inactive");
    assert.equal(ui.saveClip.href,undefined);
    assert.ok(tracks.every(t=>t.stopped));
    ui.finish.onclick();
    visible(true);
  }
}
wav.fill(0,44);
select();
await ui.check.onclick();
ws.emit("ready",{gpu:false, rate:16000});
ws.emit("cue",{gesture:"wave"});
ws.emit("caption",{role:"tutor",text:"Salut"});
ws.emit("audio",audio);
ws.emit("end");
played.at(-1).onended();
for (let i=0; i<40; i++) packet();
assert.match(ui.qualityResult.textContent,/감지하지 못해/);
assert.doesNotMatch(ui.qualityResult.textContent,/Salut|wave|마쳤어요/);
assert.equal(ws.sent.at(-1),"stop");
assert.equal(captures,0);

// The fallback mouth reads openness from the 600-1000 Hz share and brightness
// from the whole spectrum, so a rounded /u/ no longer opens like an open /a/.
const shape = vm.runInContext("mouth", browser);
const step = 48000 / 2048;
const spectrum = peaks => {
  const bins = new Uint8Array(1024);
  for (const [hz, level] of peaks) bins[Math.round(hz / step)] = level;
  return shape(bins, step);
};
const open = spectrum([[700, 255], [1200, 150]]);
const spread = spectrum([[280, 255], [2700, 220]]);
const rounded = spectrum([[320, 255], [700, 60]]);
assert.ok(open.open > .8);
assert.ok(spread.open < .2);
assert.ok(rounded.open < .2);
assert.ok(spread.bright > open.bright && open.bright > rounded.bright);

// A sibilant carries no voice below 900 Hz, so it must not open the jaw: the
// 2400 Hz band is dense and the low band is weak, as in French "sou".
const shape2 = vm.runInContext("mouth", browser);
const dense = bands => {
  const bins = new Uint8Array(1024);
  for (const [lo, hi, level] of bands) for (let hz = lo; hz <= hi; hz += step) bins[Math.round(hz / step)] = level;
  return shape2(bins, step);
};
const vowelSpectrum = dense([[200, 560, 200], [700, 1000, 200]]);
const sibilant = dense([[200, 560, 60], [700, 1000, 60], [2100, 3900, 210]]);
// The gate compares two bands, so a louder recording reaches the same verdict.
const loudSibilant = dense([[200, 560, 90], [700, 1000, 90], [2100, 3900, 250]]);
assert.ok(vowelSpectrum.open > .5, "vowel keeps its opening");
assert.ok(sibilant.open < .05, "hiss closes the jaw");
assert.ok(loudSibilant.open < .05, "a louder hiss still closes the jaw");
assert.ok(sibilant.bright > vowelSpectrum.bright);
// The scene gates its brightness floor on this, so a hiss must not carry voice.
assert.ok(sibilant.voice < .05 && loudSibilant.voice < .05, "hiss reports no voice");
assert.ok(vowelSpectrum.voice > .9, "a vowel reports voice");

// A 600-1000 Hz share only sees low vowels, so the mid ones (/e/, /o/) barely
// opened the jaw. F1 from an LPC pass lifts them: the four fixtures are the same
// French vowels Camille speaks, trimmed to the vowel.
const f1Open = vm.runInContext("f1Open", browser);
const formant = name => {
  const bytes = readFileSync(new URL(`./fixtures/vowel-${name}.wav`, import.meta.url));
  const pcm = new Int16Array(bytes.buffer.slice(bytes.byteOffset + 44, bytes.byteOffset + bytes.length));
  let peak = 0;
  for (let start = 0; start + 2048 <= pcm.length; start += 480) {
    const samples = new Float32Array(2048);
    for (let i = 0; i < 2048; i++) samples[i] = pcm[start + i] / 32768;
    peak = Math.max(peak, f1Open(samples, 48000));
  }
  return peak;
};
const height = { i: formant("i"), e: formant("e"), o: formant("o"), a: formant("a") };
assert.equal(height.i, 0, "a close /i/ leaves the jaw alone");
assert.ok(height.e > .3, `French /e/ opens the jaw (${height.e})`);
assert.ok(height.o > .3, `French /o/ opens the jaw (${height.o})`);
assert.ok(height.a > height.o && height.a > height.e, `open /a/ tops the mid rows (${JSON.stringify(height)})`);
assert.equal(f1Open(new Float32Array(2048), 48000), 0, "silence has no formant");
assert.equal(f1Open(new Float32Array(120), 48000), 0, "a window too short to resolve a formant reports nothing");

// A finished lesson leaves one short line for the next visit.
const recapText = vm.runInContext("recapText", browser);
const recapPhrases = vm.runInContext("recapPhrases", browser);
const q = text => "«\u00A0" + text + "\u00A0»";
assert.equal(recapText({ ms: 252000, turns: 12, line: "Ah, la Bretagne !", level: "b1" }),
  "지난 수업 · B1 · 4분 12초 · 12번 주고받음\nCamille: " + q("Ah, la Bretagne !"));
assert.equal(recapText({ ms: 41000 }), "지난 수업 · 41초");
assert.equal(recapText({ ms: 41000, level: "zz" }), "지난 수업 · 41초");
assert.equal(recapText({ ms: 252000, turns: 12, line: "Ah, la Bretagne !", said: "Je suis allé à Saint-Malo.", level: "b1" }, true),
  "방금 마친 수업 · B1 · 4분 12초 · 12번 주고받음\nCamille: " + q("Ah, la Bretagne !") + "\n나: " + q("Je suis allé à Saint-Malo."));
assert.equal(recapText({ ms: 41000, said: "Bonjour." }, true), "방금 마친 수업 · 41초\n나: " + q("Bonjour."));
// A correction names the phrase she is teaching; those get their own list.
assert.equal(JSON.stringify(recapPhrases(["une boulangerie", "s il vous plaît"])), JSON.stringify(["une boulangerie", "s il vous plaît"]));
assert.equal(JSON.stringify(recapPhrases(["  ", "", "une boulangerie"])), JSON.stringify(["une boulangerie"]));
assert.equal(JSON.stringify(recapPhrases("nope")), "[]");
assert.equal(JSON.stringify(recapPhrases(undefined)), "[]");
assert.equal(JSON.stringify(recapPhrases(["a", "b", "c", "d", "e", "f"])), JSON.stringify(["a", "b", "c", "d"]));
const saveRecap = vm.runInContext("saveRecap", browser);
disk.delete("camille.recap");
saveRecap({ at: Date.now(), ms: 41000, turns: 3, line: "Bonjour !" });
assert.equal(ui.recap.hidden, false);
assert.equal(ui.recapLines.textContent, "방금 마친 수업 · 41초 · 3번 주고받음\nCamille: " + q("Bonjour !"));
assert.equal(ui.recapLabel.hidden, true);
assert.equal(ui.recapPhrases.textContent, "");
assert.equal(JSON.parse(disk.get("camille.recap")).length, 1);
assert.deepEqual(JSON.parse(disk.get("camille.recap"))[0].line, "Bonjour !");
// Only the five most recent lessons are kept.
for (let i = 0; i < 7; i++) saveRecap({ at: i, ms: 60000 });
assert.equal(JSON.parse(disk.get("camille.recap")).length, 5);

// Stopping a lesson keeps the learner's own last sentence next to Camille's.
disk.delete("camille.recap");
select();
await ui.begin.onclick();
ws.emit("ready",{gpu:false,rate:16000});
ws.emit("caption",{role:"user",text:"  Je voudrais un café.  "});
ws.emit("caption",{role:"tutor",text:"Très bien !"});
ui.finish.onclick();
const finished = JSON.parse(disk.get("camille.recap")).at(-1);
assert.equal(finished.said, "Je voudrais un café.");
assert.equal(finished.line, "Très bien !");
const recapLines = ui.recapLines.textContent.split("\n");
assert.match(recapLines[0], /^방금 마친 수업 · (?:\S+ · )?0초/);
assert.equal(recapLines[1], "Camille: " + q("Très bien !"));
assert.equal(recapLines[2], "나: " + q("Je voudrais un café."));

// Camille names the phrase in guillemets; it survives into the recap.
disk.delete("camille.recap");
select();
await ui.begin.onclick();
ws.emit("ready",{gpu:false,rate:16000});
ws.emit("caption",{role:"tutor",text:"On dit plutôt « une boulangerie » et « s il vous plaît »."});
// A finished line reaches a screen reader whole, labelled by who said it.
vm.runInContext("note(active, 'user', '  Bonjour  ')", browser);
assert.equal(ui.announce.textContent, "나: Bonjour");
vm.runInContext("note(active, 'tutor', 'Salut !')", browser);
assert.equal(ui.announce.textContent, "Camille: Salut !");
vm.runInContext("note(active, 'user', '   ')", browser);
assert.equal(ui.announce.textContent, "");
ui.finish.onclick();
const keptPhrases = JSON.parse(disk.get("camille.recap")).at(-1);
assert.deepEqual(keptPhrases.phrases, ["une boulangerie", "s il vous plaît"]);
// The saved call carries the learner's share of the talking, ready for the recap.
assert.equal(typeof keptPhrases.share, "number");
assert.equal(ui.recapLabel.hidden, false);
assert.equal(ui.recapLabel.textContent, "다시 쓸 표현");
assert.equal(ui.recapPhrases.textContent, "· " + q("une boulangerie") + "\n· " + q("s il vous plaît"));

// A transcript is opt-in: nothing is stored unless the learner asks for it.
disk.delete("camille.talk");
disk.delete("camille.keep");
ui.keepTalk.checked = false;
await ui.begin.onclick();
assert.equal(ui.practice.hidden, false);
ws.emit("ready",{gpu:false,rate:16000});
ws.emit("caption",{role:"user",text:"Je prends un café."});
ws.emit("caption",{role:"tutor",text:"Parfait, un café."});
ui.finish.onclick();
assert.equal(disk.get("camille.talk"), undefined);
// The recap offers continuity where it just mattered, and one tap turns it on.
assert.equal(ui.remember.hidden, false);
ui.remember.onclick();
assert.equal(disk.get("camille.keep"), "1");
assert.equal(ui.keepTalk.checked, true);
assert.equal(ui.remember.hidden, true);
// With the switch already on the offer has nothing left to ask for.
vm.runInContext("showRecap()", browser);
assert.equal(ui.remember.hidden, true);
ui.keepTalk.checked = true;
ui.keepTalk.onchange();
assert.equal(disk.get("camille.keep"), "1");
await ui.begin.onclick();
assert.equal(ws.url.searchParams.get("memory"), "1");
assert.equal(ui.practice.hidden, false);
ws.emit("ready",{gpu:false,rate:16000});
ws.emit("caption",{role:"user",text:"Je prends un thé."});
ws.emit("caption",{role:"tutor",text:"Très bien, un thé."});
ws.emit("end",{});
assert.equal(disk.get("camille.talk"), undefined);
// The copy follows the lesson, so a tab closed before 종료 keeps what was said.
ws.emit("caption",{role:"user",text:"Et un croissant."});
assert.equal(JSON.parse(disk.get("camille.talk")).at(-1).text, "Je prends un thé.");
ws.emit("caption",{role:"tutor",text:"Avec plaisir."});
ui.finish.onclick();
const keptTalk = JSON.parse(disk.get("camille.talk"));
assert.deepEqual(keptTalk.map(line => line.role), ["user", "tutor", "user", "tutor"]);
assert.deepEqual(keptTalk.map(line => line.text), ["Je prends un thé.", "Très bien, un thé.", "Et un croissant.", "Avec plaisir."]);
assert.equal(ui.lastTalk.textContent, "나: Je prends un thé.\nCamille: Très bien, un thé.\n나: Et un croissant.\nCamille: Avec plaisir.");
// Switching it off forgets what was kept.
ui.keepTalk.checked = false;
ui.keepTalk.onchange();
assert.equal(disk.get("camille.talk"), undefined);
assert.equal(ui.lastTalk.textContent, "");

// A transcript left behind by an off switch is not kept on disk either.
disk.set("camille.talk", JSON.stringify([{ role:"user", text:"Je pars." }]));
disk.set("camille.keep", "0");
vm.runInContext("restoreTalk()", browser);
assert.equal(disk.get("camille.talk"), undefined);
assert.equal(ui.keepTalk.checked, false);

// A whole number of minutes does not need a zero-seconds tail.
assert.equal(vm.runInContext("recapText({ ms: 300000, turns: 4, level: 'b1' })", browser),
  "지난 수업 · B1 · 5분 · 4번 주고받음");
assert.equal(vm.runInContext("recapText({ ms: 305000 })", browser), "지난 수업 · 5분 5초");
assert.equal(vm.runInContext("recapText({ ms: 45000 })", browser), "지난 수업 · 45초");
// How much of the talking was the learner's: the one number that says whether a
// call was practice or listening. Under twenty seconds of speech it says nothing.
assert.equal(vm.runInContext("recapText({ ms: 300000, turns: 4, share: 38 })", browser),
  "지난 수업 · 5분 · 4번 주고받음 · 내가 38% 말했어요");
assert.equal(vm.runInContext("recapText({ ms: 300000, share: 0 })", browser), "지난 수업 · 5분");
assert.equal(vm.runInContext("talkShare(10000, 10000)", browser), 50);
assert.equal(vm.runInContext("talkShare(12000, 8000)", browser), 60);
assert.equal(vm.runInContext("talkShare(5000, 4000)", browser), 0);
assert.equal(vm.runInContext("talkShare(0, 0)", browser), 0);
// Rounding must not claim the whole call: the tutor was audible in both cases.
assert.equal(vm.runInContext("talkShare(19980, 20)", browser), 99);
assert.equal(vm.runInContext("talkShare(20, 19980)", browser), 1);
// A call under a minute is seconds, not a rounded-up minute.
assert.equal(vm.runInContext("historyLine({ ms: 45000 })", browser), "45초");
assert.equal(vm.runInContext("historyLine({ ms: 90000 })", browser), "2분");
// The week line counts only the last seven days and only calls that lasted.
assert.equal(vm.runInContext(`(() => {
  const day = 86400000, now = 5000000000000;
  return weekSummary([
    { at: now - day, ms: 600000, share: 40 },
    { at: now - 3 * day, ms: 1200000, share: 50 },
    { at: now - 9 * day, ms: 600000, share: 90 },
    { at: now - 2 * day, ms: 0, share: 30 },
  ], now);
})()`, browser), "이번 주 2번 · 30분 · 평균 45% 말함");
assert.equal(vm.runInContext("weekSummary([{ at: 4999999999000, ms: 60000 }], 5000000000000)", browser),
  "이번 주 1번 · 1분");
assert.equal(vm.runInContext("weekSummary([], 5000000000000)", browser), "");
assert.equal(vm.runInContext("weekSummary(undefined, 5000000000000)", browser), "");
// A single call cannot claim the whole week's talking either.
assert.equal(vm.runInContext("weekSummary([{ at: 4999999999000, ms: 60000, share: 100 }], 5000000000000)", browser),
  "이번 주 1번 · 1분 · 평균 99% 말함");
// The page prints that line above the last call, from the same stored list.
disk.set("camille.recap", JSON.stringify([
  { at: Date.now() - 3600000, ms: 600000, share: 50, level: "b1", line: "Très bien." },
]));
vm.runInContext("showRecap()", browser);
assert.equal(ui.week.hidden, false);
assert.equal(ui.week.textContent, "이번 주 1번 · 10분 · 평균 50% 말함");
disk.delete("camille.recap");

// Past calls are listed once there is more than one to list.
const back = days => {
  const at = new Date();
  at.setDate(at.getDate() - days);
  at.setHours(12, 0, 0, 0);
  return at.getTime();
};
const label = ms => {
  const at = new Date(ms);
  return (at.getMonth() + 1) + "월 " + at.getDate() + "일";
};
const older = [back(3), back(2), back(1)];
disk.set("camille.recap", JSON.stringify([
  { at: older[0], ms: 600000, turns: 8, level: "b1", line: "Ah, la Bretagne !", phrases: ["une boulangerie"] },
  { at: older[1], ms: 900000, turns: 12, level: "b1", line: "Très bien.", phrases: [] },
  { at: older[2], ms: 300000, turns: 4, level: "a1", line: "Bonjour.", phrases: ["s il vous plaît"] },
]));
vm.runInContext("showRecap()", browser);
assert.equal(ui.history.hidden, false);
assert.equal(ui.historyCount.textContent, "2회");
assert.equal(ui.recapList.textContent, [
  label(older[1]) + " · B1 · 15분 · 12번 주고받음",
  label(older[0]) + " · B1 · 10분 · 8번 주고받음 · " + q("une boulangerie"),
].join("\n"));
// One call is already the recap line, so the list stays folded.
disk.set("camille.recap", JSON.stringify([{ at: back(1), ms: 300000, turns: 4 }]));
vm.runInContext("showRecap()", browser);
assert.equal(ui.history.hidden, true);
// A call older than a week is not the recap line, so the list keeps it.
disk.set("camille.recap", JSON.stringify([
  { at: Date.now() - 20 * 86400000, ms: 600000, turns: 8 },
  { at: Date.now() - 10 * 86400000, ms: 900000, turns: 12 },
]));
vm.runInContext("showRecap()", browser);
assert.equal(ui.recap.hidden, true);
assert.equal(ui.history.hidden, false);
assert.equal(ui.historyCount.textContent, "2회");
// A stored call without a date still reads as one line.
assert.equal(vm.runInContext("historyLine({ ms: 60000 })", browser), "1분");
assert.equal(vm.runInContext("historyLine({ ms: 60000, level: 'b2' })", browser), "B2–C1 · 1분");
// Each row keeps the share so five calls read as a trend, not five separate facts.
assert.equal(vm.runInContext("historyLine({ ms: 1320000, turns: 23, share: 38 })", browser),
  "22분 · 23번 주고받음 · 38% 말함");
assert.equal(vm.runInContext("historyLine({ ms: 60000, share: 0 })", browser), "1분");

// The chosen level survives a visit: the Worker ignores unknown ones, the page restores it.
disk.set("camille.level", "b1");
vm.runInContext("restoreLevel()", browser);
assert.equal(vm.runInContext("level()", browser), "b1");
disk.set("camille.level", "zz");
vm.runInContext("restoreLevel()", browser);
assert.equal(vm.runInContext("level()", browser), "b1");

// The slow read is a need, not a mood: it survives the tab and the page reload.
disk.set("camille.speed", "0.75");
vm.runInContext("restoreSpeed()", browser);
assert.equal(vm.runInContext("speed", browser), 0.75);
assert.equal(ui.speed.textContent, "0.75×");
disk.set("camille.speed", "0.5");
vm.runInContext("restoreSpeed()", browser);
assert.equal(vm.runInContext("speed", browser), 0.75);
vm.runInContext("speed = 1", browser);
ui.speed.onclick();
assert.equal(disk.get("camille.speed"), "0.75");
assert.equal(ui.speed.textContent, "0.75×");
ui.speed.onclick();
assert.equal(disk.get("camille.speed"), "1");
assert.equal(ui.speed.textContent, "1.0×");
// The visible text is a rate, so the accessible name carries what it controls.
assert.equal(ui.speed.attributes["aria-label"], "재생 속도 1.0×");
assert.match(read("index.html"), /aria-label="대화 자막"/);
assert.match(read("index.html"), /<p id="tutor" lang="fr">/);

// A recap older than a week is history, not a reminder.
const showRecap = vm.runInContext("showRecap", browser);
disk.set("camille.recap", JSON.stringify([{ at: Date.now() - 8 * 24 * 60 * 60 * 1000, ms: 60000, turns: 2 }]));
showRecap();
assert.equal(ui.recap.hidden, true);
disk.set("camille.recap", JSON.stringify([{ at: Date.now() - 60000, ms: 60000, turns: 2 }]));
showRecap();
assert.equal(ui.recap.hidden, false);
assert.match(ui.recapLines.textContent, /^지난 수업 · 1분 · 2번 주고받음$/);

// The tab strip is the only thing a learner sees after switching windows, so it
// says what the call is doing.
assert.equal(browser.document.title, "Camille · 프랑스어 화상 수업");
ui.gpu.checked = ui.balance.checked = ui.startMuted.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
assert.equal(ui.practice.hidden, false);
ws.emit("ready",{gpu:true,rate:24000});
assert.equal(browser.document.title, "Camille · 수업 중");
visible(false);
events.pagehide();
assert.equal(browser.document.title, "Camille · 다시 연결 중");
visible(true);
events.pageshow();
await new Promise(resolve => setImmediate(resolve));
ws.emit("ready",{gpu:true,rate:24000});
assert.equal(browser.document.title, "Camille · 수업 중");
ui.finish.onclick();
assert.equal(browser.document.title, "Camille · 프랑스어 화상 수업");

// It hears you: the meter follows the microphone, and its slot never moves.
assert.equal(ui.micLevel.attributes?.["data-live"], undefined);
// Collapsed on the setup screen, 12px while a lesson runs: the slot is reserved
// before the microphone goes live, so nothing below it can move.
assert.match(read("style.css"), /#micLevel \{ display: flex;[^}]*height: 0/);
assert.match(read("style.css"), /main:has\(#practice:not\(\[hidden\]\)\) #micLevel \{ height: 12px/);
assert.match(read("style.css"), /main:has\(#practice:not\(\[hidden\]\)\) #status \{ padding-bottom: 0/);
// A 320x568 phone otherwise puts the mute and end buttons 26px below the fold.
assert.match(read("style.css"), /@media \(max-width: 799px\) and \(max-height: 620px\) and \(orientation: portrait\) \{[^}]*#screen \{ width: min\(100%, 34svh\)/);
assert.doesNotMatch(read("index.html"), /id="micLevel"[^>]*\shidden[ >]/);
ui.gpu.checked = ui.balance.checked = false;
ui.startMuted.checked = false;
ui.setup.onchange();
// The denial stub from an earlier lesson must not outlive it.
browser.navigator.mediaDevices.getUserMedia = async options => options.video ? videoOnly(options) :
  {getTracks:() => [track], getAudioTracks:() => [track]};
await ui.begin.onclick();
assert.equal(ui.practice.hidden, false);
ws.emit("ready",{gpu:false,rate:16000});
// Silence shows nothing at all: the bars only claim a level when there is one.
assert.equal(ui.micLevel.attributes?.["data-live"], undefined);
mic(12000);
assert.equal(ui.micLevel.attributes["data-live"], "");
assert.equal(ui.micLevel.attributes["data-level"], "3");
mic(2000);
assert.equal(ui.micLevel.attributes["data-level"], "2");
mic(1200);
assert.equal(ui.micLevel.attributes["data-level"], "1");
mic(200);
assert.equal(ui.micLevel.attributes["data-level"], "0");
assert.equal(ui.micLevel.attributes["data-live"], undefined);
await ui.talk.onclick();
ui.finish.onclick();
assert.equal(ui.micLevel.attributes["data-live"], undefined);

// A call whose socket never opened was refused, not interrupted. Parking it
// would retry the same refusal for ten minutes, so it says why and stops.
const firstTry = async () => {
  disk.delete("camille.recap");
  select();
  ui.startMuted.checked = false;
  ui.setup.onchange();
  await ui.begin.onclick();
  assert.equal(ui.practice.hidden, false);
  ws.readyState = 3;
  ws.onclose();
  await new Promise(done => setImmediate(done));
};
const options = browser.fetch;
browser.fetch = async () => ({ok:true, json:async () => ({owner:true, gemini:true, colab:true, linked:false})});
await firstTry();
assert.equal(ui.practice.hidden, true);
assert.equal(ui.status.textContent, "Google 계정을 연결하면 GPU 립싱크로 시작할 수 있어요. 설정에서 연결해 주세요.");
assert.equal(ui.begin.focused, true);
browser.fetch = async () => ({ok:true, json:async () => ({owner:true, gemini:true, colab:true, linked:true})});
await firstTry();
assert.equal(ui.status.textContent, "수업을 시작하지 못했어요. 잠시 뒤 다시 시도해 주세요.");
assert.equal(ui.practice.hidden, true);
assert.equal(ui.begin.focused, true);
browser.fetch = options;

// Captions are a preference, so they survive the next visit.
disk.set("camille.captions", "0");
vm.runInContext("restoreCaptions()", browser);
assert.equal(ui.captions.attributes["aria-hidden"], "true");
assert.equal(ui.subs.attributes["aria-pressed"], "false");
assert.equal(ui.subs.textContent, "자막 꺼짐");
ui.subs.onclick();
assert.equal(disk.get("camille.captions"), "1");
assert.equal(ui.captions.attributes["aria-hidden"], "false");
assert.equal(ui.subs.textContent, "자막 켜짐");
ui.subs.onclick();
assert.equal(disk.get("camille.captions"), "0");
disk.delete("camille.captions");
vm.runInContext("restoreCaptions()", browser);
assert.equal(ui.subs.attributes["aria-pressed"], "true");

// Pre-warm on page load when GPU toggle is enabled, status updates, toggle-off and pagehide release.
{
  const gpuRequests = [];
  let pollFn = null;
  const savedSetTimeout = browser.setTimeout;
  const savedClearTimeout = browser.clearTimeout;
  const savedFetch = browser.fetch;
  browser.setTimeout = (cb, ms) => { if (ms === 3000 || ms === 30000) pollFn = cb; return 42; };
  browser.clearTimeout = () => {};
  browser.document.hidden = false;
  disk.set("camille.gpu", "1");
  ui.gpu.checked = false;
  vm.runInContext("restoreGpu()", browser);
  assert.equal(ui.gpu.checked, true);

  let warmStep = 0;
  browser.fetch = async (url, opts = {}) => {
    gpuRequests.push([url, opts.method || "GET", !!opts.keepalive]);
    if (url === "/api/options") return { ok: true, json: async () => ({ owner: true, openai: true, gemini: true, colab: true, linked: true }) };
    if (url === "/api/gpu/warm") return { ok: true, json: async () => ({ state: "warming", phase: "gpu", message: "Colab GPU 할당 대기 중" }) };
    if (url === "/api/gpu/status") {
      warmStep++;
      return { ok: true, json: async () => (warmStep === 1
        ? { state: "ready", phase: null, message: "GPU 준비 완료", warmUntil: Date.now() + 600000 }
        : { state: "idle", phase: null, message: "", warmUntil: null }) };
    }
    return { ok: true };
  };

  await vm.runInContext("loadOptions()", browser);
  await new Promise(done => setImmediate(done));
  assert.deepEqual(gpuRequests, [
    ["/api/options", "GET", false],
    ["/api/gpu/warm", "POST", false],
  ]);
  assert.equal(ui.gpuStatus.hidden, false);
  assert.equal(ui.gpuStatus.attributes["data-state"], "warming");
  assert.match(ui.gpuStatus.textContent, /GPU 준비 중/);
  assert.match(ui.begin.textContent, /GPU 준비 중/);

  // Polling transitions the status indicator to ready.
  assert.ok(pollFn);
  const runPoll = pollFn;
  pollFn = null;
  runPoll();
  await new Promise(done => setImmediate(done));
  assert.equal(ui.gpuStatus.attributes["data-state"], "ready");
  assert.match(ui.gpuStatus.textContent, /GPU 준비 완료/);
  assert.match(ui.begin.textContent, /GPU 준비 완료/);

  // Turning off the GPU toggle persists the choice and sends a release signal.
  ui.gpu.checked = false;
  ui.gpu.onchange();
  assert.equal(disk.get("camille.gpu"), "0");
  assert.equal(ui.gpuStatus.hidden, true);
  assert.deepEqual(gpuRequests.at(-1), ["/api/gpu/release", "POST", false]);

  // Turning it back on warms again, and pagehide while idle sends a keepalive release beacon.
  ui.gpu.checked = true;
  ui.gpu.onchange();
  await new Promise(done => setImmediate(done));
  assert.equal(disk.get("camille.gpu"), "1");
  assert.equal(gpuRequests.at(-1)[0], "/api/gpu/warm");
  events.pagehide();
  assert.deepEqual(gpuRequests.at(-1), ["/api/gpu/release", "POST", true]);
  assert.equal(ui.gpuStatus.hidden, true);

  // A clean GPU lesson end keeps the warm-ready indicator visible on return to setup,
  // and pagehide during an active GPU lesson does NOT send /api/gpu/release.
  ui.gpu.checked = ui.balance.checked = ui.startMuted.checked = true;
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("ready", { rate: 24000, gpu: true });
  const beforeHide = gpuRequests.length;
  events.pagehide();
  assert.equal(gpuRequests.length, beforeHide);
  events.pageshow();
  ws.emit("ready", { rate: 24000, gpu: true });
  ui.finish.onclick();
  assert.equal(ui.gpuStatus.hidden, false);
  assert.equal(ui.gpuStatus.attributes["data-state"], "ready");
  assert.match(ui.gpuStatus.textContent, /GPU 준비 완료/);

  browser.setTimeout = savedSetTimeout;
  browser.clearTimeout = savedClearTimeout;
  browser.fetch = savedFetch;
}

// OpenAI GPT-Live-1.2 WebRTC duplex: SDP relay, sendonly H.264 video transceiver,
// oai-events handling, camera & screen share replaceTrack without renegotiation,
// remote audio tap -> Colab GPU lipsync anchor sync, daily cap cutoff, and WS fallback.
{
  const flush = async () => {
    for (let i = 0; i < 6; i++) await new Promise(done => setImmediate(done));
  };
  vm.runInContext("scene = {update:observe}", browser);
  const pcs = [];
  const delays = [];
  const worklets = [];
  const savedFetch = browser.fetch;
  const savedWorklet = browser.AudioWorkletNode;
  const savedGetUserMedia = browser.navigator.mediaDevices.getUserMedia;
  const savedCreateElement = browser.document.createElement;
  const savedCreateDelay = AudioContext.prototype.createDelay;

  AudioContext.prototype.createDelay = function () {
    const node = { delayTime: { value: 0 }, connect: noop, disconnect: noop };
    delays.push(node);
    return node;
  };
  browser.AudioWorkletNode = class {
    constructor() {
      this.port = { postMessage: noop, onmessage: null };
      worklets.push(this);
    }
    connect() {}
    disconnect() {}
  };
  browser.document.createElement = tag => {
    if (tag === "audio") return { play: async () => {}, pause: noop, srcObject: null };
    if (tag === "a") return { href: "", rel: "", target: "", textContent: "" };
    return savedCreateElement ? savedCreateElement(tag) : {};
  };
  browser.RTCRtpSender = {
    getCapabilities(kind) {
      if (kind !== "video") return { codecs: [] };
      return { codecs: [{ mimeType: "video/VP8" }, { mimeType: "video/H264" }, { mimeType: "video/VP9" }] };
    },
  };
  browser.RTCPeerConnection = class {
    iceGatheringState = "complete";
    connectionState = "new";
    iceConnectionState = "new";
    transceivers = [];
    offerCount = 0;
    closed = false;
    constructor() { pcs.push(this); }
    addTransceiver(trackOrKind, init = {}) {
      const sender = {
        track: typeof trackOrKind === "string" ? null : trackOrKind,
        replaced: [],
        async replaceTrack(next) { this.track = next; this.replaced.push(next); },
      };
      const tx = {
        kind: typeof trackOrKind === "string" ? trackOrKind : trackOrKind.kind,
        direction: init.direction,
        sender,
        codecPreferences: null,
        setCodecPreferences(codecs) { this.codecPreferences = codecs; },
      };
      this.transceivers.push(tx);
      return tx;
    }
    createDataChannel(label) {
      this.dc = {
        label,
        readyState: "open",
        sent: [],
        closed: false,
        send(text) { this.sent.push(JSON.parse(text)); },
        close() { this.readyState = "closed"; this.closed = true; },
        emit(obj) { this.onmessage?.({ data: JSON.stringify(obj) }); },
      };
      return this.dc;
    }
    async createOffer() {
      this.offerCount++;
      return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n" };
    }
    async setLocalDescription(desc) { this.localDescription = desc; }
    async setRemoteDescription(desc) { this.remoteDescription = desc; }
    close() { this.closed = true; }
  };

  let camTracks = [], screenTracks = [];
  browser.navigator.mediaDevices.getUserMedia = async opts => {
    if (opts.video) {
      const vt = { kind: "video", id: "cam-" + (camTracks.length + 1), stopped: false, stop() { this.stopped = true; } };
      camTracks.push(vt);
      return { getTracks: () => [vt], getVideoTracks: () => [vt] };
    }
    const at = { kind: "audio", enabled: false, stop: noop };
    return { getTracks: () => [at], getAudioTracks: () => [at] };
  };
  browser.navigator.mediaDevices.getDisplayMedia = async () => {
    const st = { kind: "video", id: "screen-" + (screenTracks.length + 1), stopped: false, stop() { this.stopped = true; } };
    screenTracks.push(st);
    return { getTracks: () => [st], getVideoTracks: () => [st] };
  };

  const sdpPosts = [];
  let sdpResponse = () => ({
    ok: true, status: 200,
    json: async () => ({ sdp: "v=0\r\na=answer\r\n", sessionId: "live_rtc_1", remainingSeconds: 1800 }),
  });
  browser.fetch = async (url, init = {}) => {
    if (url === "/api/live/webrtc") {
      sdpPosts.push(JSON.parse(init.body));
      return sdpResponse();
    }
    return { ok: true, json: async () => ({ owner: true, openai: true, gemini: true, colab: true, linked: true }) };
  };

  // Start OpenAI lesson with GPU enabled & muted initially.
  provider.value = "openai";
  ui.gpu.checked = ui.balance.checked = ui.startMuted.checked = true;
  ui.setup.onchange();
  assert.match(ui.cost.textContent, /\$0\.05.*\$0\.07.*\$0\.02.*30분/);

  await ui.begin.onclick();
  assert.equal(ws.url.searchParams.get("provider"), "openai");
  assert.equal(ws.url.searchParams.get("transport"), "webrtc");

  // Server initializes WebRTC with a session token.
  ws.emit("webrtc_init", { token: "rtc-token-1", gpu: true, remainingSeconds: 1800 });
  await flush();

  const pc = pcs.at(-1);
  assert.ok(pc);
  assert.equal(pc.offerCount, 1);
  assert.equal(pc.transceivers.length, 2);
  assert.equal(pc.transceivers[0].kind, "audio");
  assert.equal(pc.transceivers[0].direction, "sendrecv");
  const videoTx = pc.transceivers[1];
  assert.equal(videoTx.kind, "video");
  assert.equal(videoTx.direction, "sendonly");
  assert.equal(videoTx.sender.track, null); // Camera OFF by default
  assert.equal(videoTx.codecPreferences[0].mimeType, "video/H264");
  assert.equal(pc.dc.label, "oai-events");
  assert.equal(sdpPosts.length, 1);
  assert.equal(sdpPosts[0].token, "rtc-token-1");
  assert.match(sdpPosts[0].sdp, /^v=0\r\n/);
  assert.equal(pc.remoteDescription.type, "answer");
  // WebRTC MUST NOT send session.start; it waits for session.started.
  assert.equal(pc.dc.sent.some(e => e.type === "session.start"), false);
  assert.equal(ui.camera.disabled, true);

  // session.started activates controls and enables camera + screen share.
  pc.dc.emit({ type: "session.started", session: { id: "live_rtc_1" } });
  assert.equal(ws.sent.at(-1), "webrtc_started");
  assert.equal(ui.camera.disabled, false);
  assert.equal(ui.share.hidden, false);
  assert.equal(ui.share.disabled, false);
  assert.match(ui.cameraNote.textContent, /OpenAI.*\$0\.07/);

  // Camera toggle ON uses replaceTrack(camTrack) with zero renegotiation.
  await ui.camera.onclick();
  assert.equal(pc.offerCount, 1);
  assert.equal(videoTx.sender.track, camTracks[0]);
  assert.equal(ui.camera.textContent, "카메라 끄기");
  assert.equal(ui.selfView.hidden, false);
  assert.match(ui.cameraNote.textContent, /OpenAI에 카메라 영상 공유 중/);

  // Switching to Screen Share stops camera and attaches screen track on the SAME transceiver.
  await ui.share.onclick();
  assert.equal(pc.offerCount, 1);
  assert.equal(camTracks[0].stopped, true);
  assert.equal(videoTx.sender.track, screenTracks[0]);
  assert.equal(ui.share.textContent, "공유 중지");
  assert.equal(ui.camera.textContent, "카메라 켜기");
  assert.match(ui.cameraNote.textContent, /OpenAI에 화면 공유 중/);

  // Browser "Stop sharing" ends screen share via replaceTrack(null) with zero renegotiation.
  screenTracks[0].onended();
  assert.equal(pc.offerCount, 1);
  assert.equal(videoTx.sender.track, null);
  assert.equal(ui.selfView.hidden, true);
  assert.equal(ui.share.textContent, "화면 공유");

  // Camera ON then OFF via button toggles replaceTrack cleanly.
  await ui.camera.onclick();
  assert.equal(videoTx.sender.track, camTracks[1]);
  await ui.camera.onclick();
  assert.equal(camTracks[1].stopped, true);
  assert.equal(videoTx.sender.track, null);
  assert.equal(pc.offerCount, 1);

  // oai-events: transcripts, validated avatar_cue (+ function_call_output + response.create),
  // rejected invalid avatar_cue, and safe web_search sources.
  const links = [];
  ui.sources.append = a => links.push(a);
  pc.dc.emit({ type: "session.input_transcript.delta", delta: "Bonjour Camille" });
  pc.dc.emit({ type: "session.output_transcript.delta", delta: "Salut ! « Comment ça va ? »" });
  assert.equal(ui.user.textContent, "Bonjour Camille");
  assert.equal(ui.tutor.textContent, "Salut ! « Comment ça va ? »");

  pc.dc.emit({
    type: "response.event",
    event: {
      type: "response.output_item.done",
      item: {
        type: "function_call", call_id: "rtc_cue_1", name: "avatar_cue",
        arguments: JSON.stringify({ expression: "smile", gesture: "wave" }),
      },
    },
  });
  frame();
  assert.equal(cue.expression, "smile");
  assert.equal(cue.gesture, "wave");
  assert.deepEqual(pc.dc.sent.slice(-2), [
    {
      type: "response.item.create",
      item: { type: "function_call_output", call_id: "rtc_cue_1", output: JSON.stringify({ result: "ok" }) },
    },
    { type: "response.create" },
  ]);

  // Invalid avatar_cue args never update cue, still acknowledge with error.
  pc.dc.emit({
    type: "response.event",
    event: {
      type: "response.output_item.done",
      item: {
        type: "function_call", call_id: "rtc_cue_bad", name: "avatar_cue",
        arguments: JSON.stringify({ expression: "smile", gesture: "dance" }),
      },
    },
  });
  assert.equal(cue.gesture, "wave");
  assert.ok(JSON.parse(pc.dc.sent.at(-2).item.output).error);
  assert.deepEqual(pc.dc.sent.at(-1), { type: "response.create" });

  // Safe web_search sources render, unsafe http links are dropped.
  pc.dc.emit({
    type: "response.event",
    event: {
      type: "response.completed",
      response: {
        output: [{
          type: "web_search_call",
          action: {
            sources: [
              { title: "Bad", url: "http://evil.example/" },
              { title: "RFI", url: "https://www.rfi.fr/fr/" },
            ],
          },
        }],
      },
    },
  });
  assert.deepEqual(links.map(a => a.href), ["https://www.rfi.fr/fr/"]);

  // Remote audio track -> DelayNode(0.22) + AudioWorklet tap -> DO lipsync -> synced GPU frames.
  const remoteTrack = { kind: "audio" };
  pc.ontrack({ track: remoteTrack, streams: [{ getAudioTracks: () => [remoteTrack] }] });
  await flush();
  assert.equal(delays.at(-1).delayTime.value, 0.22);
  const tapNode = worklets.at(-1);
  ctx.currentTime = 1.0;
  const voicedChunk = new Int16Array(640).fill(2000).buffer;
  tapNode.port.onmessage({ data: voicedChunk });
  tapNode.port.onmessage({ data: voicedChunk });
  assert.equal(ws.last.type, "lipsync");
  assert.equal(ws.last.id, 1);
  assert.equal(ws.last.reset, true);
  assert.equal(atob(ws.last.data).length, 2560);
  // DO returns Colab GPU frames for id 1; advancing audio clock to 1.0 + 0.22 - 0.04 = 1.18 renders pose!
  ws.emit("frames", { id: 1, frames: [btoa("Z"), btoa("Y")], fps: 25 });
  ctx.currentTime = 1.19;
  frame();
  assert.equal(pose, "Z".charCodeAt(0));

  // Cut button interrupts via oai-events and resets DO GPU lipsync queue.
  ui.cut.onclick();
  assert.deepEqual(pc.dc.sent.at(-1), {
    type: "session.instructions.append", delegation_id: null, content: "Stop speaking now.",
  });
  assert.ok(ws.sent.includes("lipsync_reset"));
  assert.ok(ws.sent.includes("turn"));

  // Server daily_cap error closes WebRTC cleanly via session.close and stops the lesson.
  ws.emit("error", { code: "daily_cap", message: "오늘 API 수업 상한 30분에 닿아 수업을 마쳤어요." });
  assert.deepEqual(pc.dc.sent.at(-1), { type: "session.close" });
  assert.equal(pc.closed, true);
  assert.equal(ui.practice.hidden, true);
  assert.match(ui.status.textContent, /상한 30분/);

  // WebRTC ICE failure before session.started falls back seamlessly to WS voice-only mode.
  ui.gpu.checked = false;
  ui.startMuted.checked = true;
  ui.setup.onchange();
  await ui.begin.onclick();
  ws.emit("webrtc_init", { token: "rtc-token-2", gpu: false, remainingSeconds: 1800 });
  await flush();
  const pcFail = pcs.at(-1);
  pcFail.connectionState = "failed";
  pcFail.onconnectionstatechange();
  assert.equal(pcFail.closed, true);
  assert.equal(ws.sent.at(-1), "fallback_ws");
  ws.emit("ready", { rate: 16000, gpu: false });
  assert.equal(ui.camera.disabled, true);
  assert.equal(ui.share.hidden, true);
  ui.finish.onclick();

  // 429 daily_cap from /api/live/webrtc NEVER triggers WS fallback.
  sdpResponse = () => ({
    ok: false, status: 429,
    json: async () => ({ error: "daily_cap", message: "오늘 API 수업 상한 30분을 다 썼어요." }),
  });
  await ui.begin.onclick();
  ws.emit("webrtc_init", { token: "rtc-token-3", gpu: false, remainingSeconds: 10 });
  await flush();
  assert.equal(ws.sent.includes("fallback_ws"), false);
  assert.equal(ui.practice.hidden, true);
  assert.match(ui.status.textContent, /상한 30분/);

  // 502 invalid_answer (e.g. missing sessionId) triggers WS voice-only fallback cleanly.
  sdpResponse = () => ({
    ok: false, status: 502,
    json: async () => ({ error: "invalid_answer", message: "WebRTC 응답 형식이 올바르지 않아요." }),
  });
  await ui.begin.onclick();
  ws.emit("webrtc_init", { token: "rtc-token-4", gpu: false, remainingSeconds: 600 });
  await flush();
  assert.equal(ws.sent.at(-1), "fallback_ws");
  ws.emit("ready", { rate: 16000, gpu: false });
  assert.equal(ui.camera.disabled, true);
  ui.finish.onclick();

  // Restore mocks cleanly.
  delete browser.RTCPeerConnection;
  delete browser.RTCRtpSender;
  delete browser.navigator.mediaDevices.getDisplayMedia;
  browser.navigator.mediaDevices.getUserMedia = savedGetUserMedia;
  browser.AudioWorkletNode = savedWorklet;
  browser.document.createElement = savedCreateElement;
  browser.fetch = savedFetch;
  AudioContext.prototype.createDelay = savedCreateDelay;
}
