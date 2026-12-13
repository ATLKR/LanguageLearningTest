import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'

// Exercise the actual CPU mesh with no display, images or real timers.
const mock = `
  export * from '${import.meta.resolve('three')}'
  export class TextureLoader { loadAsync() { return {} } }
  export class WebGLRenderer {
    setPixelRatio() {}
    render(scene) {
      globalThis.face = scene.children[0].geometry.attributes.position
      globalThis.arch = scene.children[1].geometry.attributes.position
      globalThis.shade = scene.children[1].geometry.attributes.color
      globalThis.handVisible = !!scene.children[2]?.visible
    }
  }`
const hooks = registerHooks({
  resolve(id, ctx, next) {
    return id === 'three' ? { shortCircuit:true, url:'data:text/javascript,' + encodeURIComponent(mock) } : next(id, ctx)
  }
})
const { createCamille } = await import('./scene.js')
hooks.deregister()
globalThis.document = {}
globalThis.ResizeObserver = class { observe() {} }
globalThis.devicePixelRatio = 1
async function pose(input, reduced = false, until = 800) {
  let now = 0
  globalThis.performance = { now:() => now }
  globalThis.matchMedia = () => ({ matches:reduced })
  const scene = await createCamille({clientHeight:480})
  for (now=40; now<=until; now+=40) {
    const frame = typeof input==='function' ? input(now) : input
    scene.update({volume:0, vowel:.4, listening:true, ...frame})
  }
  // A nod lowers the nose relative to the cheeks, even when the torso rises.
  const nod = face.getY(1)-(face.getY(234)+face.getY(454))/2
  return [face.getX(159), face.getY(65), face.getZ(1), nod, face.getY(61),
    face.getY(159)-face.getY(145), face.getY(13)-face.getY(14), face.getX(520), face.getX(543)]
}
const rest = await pose({})
const blink = await pose({}, false, 2480)
// At contact both lower lids have lifted into the lash transition. Neither
// mesh crosses over its upper lid, even when the open exposure is hidden.
for (const gap of [blink[5], face.getY(386)-face.getY(374)]) {
  assert.ok(gap>0 && gap<9)
}
assert.equal((await pose({}, true, 2480))[5], (await pose({}, true))[5])
assert.ok((await pose({thinking:true}))[0] > rest[0])
const hearing = await pose({userVoice:.4})
assert.ok(hearing[1] > rest[1])
assert.ok(hearing[7] > rest[7]) // shoulder follows the turn
assert.equal(hearing[8], rest[8]) // studio wall stays put
assert.ok((await pose({userVoice:.4, mode:'calm'}))[7] < hearing[7])
assert.ok((await pose({resumed:true}))[2] > rest[2])
assert.ok((await pose({userVoice:.4}, false, 1800))[3] < (await pose({}, false, 1800))[3])
assert.deepEqual(await pose({thinking:true}, true), await pose({}, true))
assert.deepEqual(await pose({userVoice:.4}, true), await pose({}, true))
const cue = expression => ({ cue:{ expression, gesture:'none', at:0 } })
const onset = await pose(cue('surprised'), false, 40)
const neutral = await pose({}, false, 40)
assert.ok(onset[1]>neutral[1] && Math.abs(onset[6]-neutral[6])<1) // brows lead
const before = await pose({}, false, 400)
const surprise = await pose(cue('surprised'), false, 400)
assert.ok(surprise[1]>before[1] && surprise[5]>before[5] && surprise[6]>before[6])
// At peak, the upper lip covers the arch and the aperture rounds out.
assert.ok(face.getY(13)<arch.getY(42) && face.getX(415)-face.getX(191)<3*surprise[6])
// The arch and tongue catch more light than the recess between them.
assert.ok(shade.getX(42)>shade.getX(76) && shade.getX(110)>shade.getX(76))
assert.deepEqual(await pose(cue('surprised'), true), await pose({}, true))
assert.ok((await pose(cue('smile')))[4] > rest[4])
// A neutral CUDA packet still permits expression at the corners of the lips.
const gpu = new Uint8Array(523).fill(128)
gpu[0] = 0
const talking = await pose({pose:gpu, ...cue('smile')})
assert.ok(talking[4] > rest[4])
// A slight change of yaw can round the projected Float32 gap differently.
assert.ok(Math.abs(talking[6]-rest[6]) < .0001)
const closed = await pose({speaking:true, pose:gpu, ...cue('surprised')}, false, 400)
assert.ok(Math.abs(closed[6]) < 1)
// play() marks speech as scheduled before either the meter or CUDA moves.
const vowel = gpu.slice()
vowel[0] = 128
vowel[17] = 84 // lower lip landmark 14 moves down 22 units
for (const lead of [0,80]) for (const packet of [undefined,vowel]) {
  const frame = now => ({speaking:true, ...(now>=lead ? {volume:.16,pose:packet} : {})})
  const normal = await pose(frame,false,400)
  const tilt = () => face.getY(234)-face.getY(454)
  const cheeks = () => (face.getY(206)+face.getY(436))/2-face.getY(1)
  const level = tilt(), neutralCheeks = cheeks()
  const reaction = await pose(now => ({...frame(now),...cue('surprised')}),false,400)
  assert.ok(tilt()>level+60 && cheeks()<neutralCheeks-8 && reaction[5]>normal[5])
  assert.ok(Math.abs(reaction[6]-normal[6])<1 && shade.array.every(v=>v===1))
}
let time = 100
globalThis.performance = { now:() => time }
const scene = await createCamille({clientHeight:480})
const voice = {speaking:true,volume:.4,vowel:.4,pose:gpu}
assert.equal(scene.update(voice), true)
assert.equal(scene.update(voice), undefined)
time += 40
assert.equal(scene.update({...voice,pose:gpu.subarray(1)}), false)
// A raised, open corner must still have a recessed surface behind it.
await pose({speaking:true,volume:.3,...cue('smile')})
assert.ok(arch.getY(15) > face.getY(415) && arch.getZ(15) < face.getZ(415))
assert.ok(shade.array.every(value => value===1))
assert.ok((await pose(cue('nod'), false, 160))[3] < (await pose({}, false, 160))[3])
assert.deepEqual(await pose(cue('curious'), true), await pose({}, true))
await pose({cue:{expression:'smile',gesture:'wave',at:0}})
assert.equal(handVisible, true)
