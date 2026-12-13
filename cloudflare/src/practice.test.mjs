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
let permissions = 0, ws, ctx, port, frame, pose;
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
  send(data) { this.sent.push(typeof data === "string" ? JSON.parse(data).type : "pcm"); }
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
  observe:state => { pose = state.pose?.[0]; },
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
