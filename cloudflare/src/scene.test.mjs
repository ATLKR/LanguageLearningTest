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
  for (now=40; now<=until; now+=40) scene.update({volume:0, vowel:.4, listening:true, ...input})
  // A nod lowers the nose relative to the cheeks, even when the torso rises.
  const nod = face.getY(1)-(face.getY(234)+face.getY(454))/2
  return [face.getX(159), face.getY(65), face.getZ(1), nod, face.getY(61),
    face.getY(159)-face.getY(145), face.getY(13)-face.getY(14), face.getX(520), face.getX(543)]
}
const rest = await pose({})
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
const surprise = await pose(cue('surprised'), false, 400)
const before = await pose({}, false, 400)
assert.ok(surprise[1]>before[1] && surprise[5]>before[5] && surprise[6]>before[6])
assert.ok((await pose(cue('smile')))[4] > rest[4])
assert.ok((await pose(cue('nod'), false, 160))[3] < (await pose({}, false, 160))[3])
assert.deepEqual(await pose(cue('curious'), true), await pose({}, true))
await pose({cue:{expression:'smile',gesture:'wave',at:0}})
assert.equal(handVisible, true)
