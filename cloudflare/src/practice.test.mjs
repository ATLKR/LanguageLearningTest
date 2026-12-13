import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

// No browser, network, hardware or real timers.
const read = name => readFileSync(new URL("../public/practice/" + name, import.meta.url), "utf8");
const noop = () => {};
const ui = Object.fromEntries([...read("index.html").matchAll(/ id="(\w+)"/g)].map(([, id]) => [
  id, { textContent:"", classList:{toggle:noop, remove:noop}, removeAttribute:noop },
]));
const provider = { value:"gemini" };
const track = { stop:noop };
let permissions = 0, ws, ctx, port, frame, pose, mode;
const played = [];
class AudioContext {
  currentTime = 0;
  audioWorklet = { addModule:noop };
  constructor() { ctx = this; }
  resume() {}
  close() {}
  createMediaStreamSource() { return {connect:node => node}; }
  createAnalyser() { return {connect:noop, fftSize:128, getFloatTimeDomainData:noop, getByteFrequencyData:noop}; }
  createBuffer(_, n, rate) { return {duration:n/rate, getChannelData:() => new Float32Array(n)}; }
  createBufferSource() {
    return {playbackRate:{}, connect:noop, start(t){ this.at = t; played.push(this); }, stop(){ this.stopped = true; }};
  }
}
class WebSocket {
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
const browser = vm.createContext({
  AudioContext, WebSocket, URL, atob, performance, location:{href:"https://example.com/", protocol:"https:"},
  AudioWorkletNode:class { port = port = {postMessage:noop}; connect() {} },
  document:{ getElementById:id => ui[id], querySelector:() => provider, querySelectorAll:() => [provider], addEventListener:noop },
  window:{addEventListener:noop}, matchMedia:() => ({matches:false}),
  navigator:{mediaDevices:{getUserMedia:async () => {
    permissions++;
    return {getTracks:() => [track], getAudioTracks:() => [track]};
  }}},
  fetch:async () => ({ok:true, json:async () => ({owner:true, gemini:true, colab:true, linked:true})}),
  setTimeout:noop, clearTimeout:noop, setInterval:() => 1, clearInterval:noop,
  requestAnimationFrame:cb => { frame = cb; }, cancelAnimationFrame:noop,
  observe:state => { pose = state.pose?.[0]; mode = state.mode; },
});
vm.runInContext(read("live.js") + "\nscene = {update:observe}", browser);
await new Promise(resolve => setImmediate(resolve));
ui.startMuted.checked = ui.gpu.checked = ui.balance.checked = true;
ui.setup.onchange();
await ui.begin.onclick();
assert.equal(ws.url.searchParams.get("continuous"), "1");
ws.emit("ready", {rate:24000, gpu:true});
assert.equal(permissions, 0);
assert.deepEqual(ws.sent, []);
await ui.talk.onclick();
assert.equal(permissions, 1);
assert.deepEqual(ws.sent, ["start"]);
const voice = ui.status.textContent;
ws.emit("status", {message:"GPU"});
assert.equal(ui.status.textContent, voice);
assert.equal(ui.avatarStatus.textContent, "GPU");
const audio = {data:btoa("\0".repeat(19200))};
ws.emit("audio", {...audio,id:1});
assert.equal(played.length, 1);
ws.emit("audio", {...audio,id:2});
ws.emit("frames", {id:2, frames:[btoa("a"),btoa("b")], fps:25});
ctx.currentTime = played[1].at;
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
ws.emit("caption", {role:"user",text:"Bonjour"});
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
ctx.currentTime += .3;
ws.emit("audio", {...audio,id:5});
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
assert.match(ui.lessonMode.textContent, /Calm/);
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
ws.emit("ready", {rate:16000});
await ui.camera.onclick();
assert.deepEqual(ws.sent, ["start","camera","video"]);
assert.equal(ws.last.type, "video");
mic(3200); mic(3200); mic(3200);
assert.equal(ws.last.type, "speech");
for (let i=0; i<24; i++) mic(0);
assert.equal(ws.last.type, "pause");
ws.emit("thinking", {active:true});
assert.equal(ui.cut.hidden, false);
ui.cut.onclick();
assert.equal(ws.last.type, "interrupt");
assert.equal(ui.cut.hidden, true);
for (let i=0; i<25; i++) mic(1000);
for (let i=0; i<50; i++) mic(4500);
for (let i=0; i<75; i++) mic(1000);
assert.equal(ws.sent.filter(e => e === "pause").length, 2);
await ui.talk.onclick();
ui.startMuted.checked = true;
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
