import { registerHooks } from 'node:module'
import assert from 'node:assert/strict'
import mesh from './camille.json' with { type:'json' }

// Exercise the actual CPU mesh with no display, images or real timers.
const mock = `
  export * from '${import.meta.resolve('three')}'
  export class TextureLoader {
    async loadAsync(path) {
      if (path.endsWith('articulation.webp') && globalThis.missingAtlas) throw Error('404')
      if (path.endsWith('expression.webp') && globalThis.expressionGate) return globalThis.expressionGate()
      if (path.endsWith('studio.webp') && globalThis.portraitGate) return globalThis.portraitGate()
      return {image:{width:640,height:192, src:path}}
    }
  }
  export class WebGLRenderer {
    setPixelRatio() {}
    render(scene) {
      globalThis.face = scene.children[0].geometry.attributes.position
      globalThis.articulationUV = scene.children[0].geometry.attributes.articulation
      globalThis.material = scene.children[0].material.uniforms
      globalThis.arch = scene.children[1].geometry.attributes.position
      globalThis.archUV = scene.children[1].geometry.attributes.uv
      globalThis.tongueUV = scene.children[1].geometry.attributes.tongue
      globalThis.archGrid = scene.children[1].geometry.attributes.grid
      globalThis.mouthMaterial = scene.children[1].material
      globalThis.mouthVisible = scene.children[1].visible
      globalThis.shade = scene.children[1].geometry.attributes.exposure
      globalThis.handVisible = !!scene.children[2]?.visible
      globalThis.wrist = scene.children[2]?.position.clone()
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
// The face must appear from the compressed portrait, before the full exposure
// or the mouth interior arrive: on a slow connection those are three times its
// size and would hold the first frame off screen.
const settle = async (n = 4) => { for (let i = 0; i < n; i++) await new Promise(done => setImmediate(done)) }
let openPortrait
globalThis.portraitGate = () => new Promise(done => { openPortrait = done })
const plain = await createCamille({clientHeight:480})
plain.update({volume:0, vowel:.4, listening:true})
assert.match(material.portrait.value.image.src, /studio-lite\.webp$/)
await settle()
assert.equal(typeof openPortrait, "function")
const sharp = {image:{width:1122, height:1402, src:'./studio.webp'}, dispose(){}}
openPortrait(sharp)
await settle()
assert.equal(material.portrait.value, sharp)
globalThis.portraitGate = null
// The mouth interior loads only after the portrait is sharp.
let openExpression
globalThis.expressionGate = () => new Promise(done => { openExpression = done })
const early = await createCamille({clientHeight:480})
early.update({volume:0, vowel:.4, listening:true})
assert.equal(material.expression.value.image.width, 1)
await settle()
assert.equal(typeof openExpression, "function")
const detail = {image:{width:1122, height:1402}, dispose(){}}
openExpression(detail)
await settle()
assert.equal(material.expression.value, detail)
globalThis.expressionGate = null
const blink = await pose({}, false, 2480)
// At contact both lower lids have lifted into the lash transition. Neither
// mesh crosses over its upper lid, even when the open exposure is hidden.
for (const gap of [blink[5], face.getY(386)-face.getY(374)]) {
  assert.ok(gap>0 && gap<9)
}
assert.equal((await pose({}, true, 2480))[5], (await pose({}, true))[5])
// A wide gaze shift can carry its own blink. It never moves the standing
// schedule, so the 2.4 s contact above still lands where it did.
async function blinkTimes(until) {
  let now = 0
  globalThis.performance = { now:() => now }
  globalThis.matchMedia = () => ({ matches:false })
  const watching = await createCamille({clientHeight:480})
  const times = []
  let open = true
  for (now = 40; now <= until; now += 40) {
    watching.update({ volume:0, vowel:.4, listening:true })
    if (material.blink.value > .02) { if (open) times.push(now/1000); open = false }
    else open = true
  }
  return times
}
const blinks = await blinkTimes(4000)
assert.ok(blinks[0] < 2, `a gaze shift blinks first (${blinks})`)
assert.ok(blinks.some(at => at > 2.3 && at < 2.6), `the 2.4 s schedule still holds (${blinks})`)
// Eyes are never still, but they do not jitter either: a hashed saccade lands
// every second or so and the gaze holds between. Vertex 385 is the right pupil.
async function eyeWalk() {
  let now = 0
  globalThis.performance = { now:() => now }
  globalThis.matchMedia = () => ({ matches:false })
  const walking = await createCamille({clientHeight:480})
  const xs = []
  for (now = 40; now <= 4000; now += 40) {
    walking.update({volume:0, vowel:.4, listening:true})
    xs.push(face.getX(385))
  }
  const steps = xs.slice(1).map((v,i) => Math.abs(v-xs[i])).sort((a,b) => a-b)
  return { still:steps[Math.floor(steps.length*.6)], jump:steps.at(-1) }
}
const walk = await eyeWalk()
assert.ok(walk.jump > 1, `a saccade moves the pupil (${walk.jump.toFixed(2)})`)
assert.ok(walk.still < .2, `the gaze holds between saccades (${walk.still.toFixed(2)})`)
assert.deepEqual(await eyeWalk(), walk) // hashed, not random: same walk every run
assert.ok((await pose({thinking:true}))[0] > rest[0])
const hearing = await pose({userVoice:.4})
assert.ok(hearing[1] > rest[1])
assert.ok(hearing[7] > rest[7]) // shoulder follows the turn
assert.equal(hearing[8], rest[8]) // studio wall stays put
assert.ok((await pose({userVoice:.4, mode:'calm'}))[7] < hearing[7])
assert.ok((await pose({resumed:true}))[2] > rest[2])
assert.ok((await pose({userVoice:.4}, false, 1800))[3] < (await pose({}, false, 1800))[3])
assert.deepEqual(await pose({thinking:true}, true), await pose({}, true))
// A long turn followed by a real processing wait. Return to attention once,
// then settle without opening the mouth or starting a countdown gesture.
const turn = thinking => ms => ms<=3600 ? {userVoice:.45} : {thinking}
const lean = []
for (const wait of [2200,7000]) {
  const idle = await pose(turn(false),false,3600+wait)
  const active = await pose(turn(true),false,3600+wait)
  lean.push(active[2]-idle[2])
  assert.equal(mouthVisible,false)
}
assert.ok(lean[0]>12 && lean[1]>2 && lean[1]<lean[0]/2)
assert.deepEqual(await pose({thinking:true},true,7000),await pose({},true,7000))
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
// Loudness rides along with the jaw instead of pinning it: the old 2*volume
// gain drew /e/ and /a/ with the same mouth at a speaking level.
async function lipHeight(vowel, volume) {
  await pose({ speaking:true, listening:false, volume, vowel, spread:.5 })
  return face.getY(13)-face.getY(14)
}
const tight = await lipHeight(.2,.9), average = await lipHeight(.5,.9)
const wide = await lipHeight(.9,.9), soft = await lipHeight(.9,.3)
assert.ok(wide > average*1.3 && average > tight*1.3, `aperture ${tight}/${average}/${wide}`)
assert.ok(soft < wide*.85, `a quiet phrase stays smaller (${soft} vs ${wide})`)
// Lips part slower than they meet. The gap left after each frame shrinks by
// e^-rate, so the ratio between two frames compares the rates without needing
// the frame time: opening leaves a bigger remainder than closing.
async function jawSettled(vowel) {
  let now = 0
  globalThis.performance = { now:() => now }
  globalThis.matchMedia = () => ({ matches:false })
  const settled = await createCamille({clientHeight:480})
  for (now = 40; now <= 30*40; now += 40) {
    settled.update({ speaking:true, listening:false, volume:.8, vowel, spread:.5 })
  }
  return material.jaw.value
}
async function jawStep(from, to) {
  let now = 0
  globalThis.performance = { now:() => now }
  globalThis.matchMedia = () => ({ matches:false })
  const stepping = await createCamille({clientHeight:480})
  for (now = 40; now <= 25*40; now += 40) {
    stepping.update({ speaking:true, listening:false, volume:.8, vowel:from, spread:.5 })
  }
  const gaps = []
  for (let i = 0; i < 3; i++) {
    now += 40
    stepping.update({ speaking:true, listening:false, volume:.8, vowel:to, spread:.5 })
    gaps.push(material.jaw.value)
  }
  return gaps
}
const apart = await jawSettled(.95), shut = await jawSettled(.15)
const openGaps = await jawStep(.15,.95), shutGaps = await jawStep(.95,.15)
const openRemainder = (apart - openGaps[2]) / (apart - openGaps[0])
const shutRemainder = (shutGaps[2] - shut) / (shutGaps[0] - shut)
assert.ok(openRemainder > shutRemainder*1.4,
  `lips meet faster than they part (${shutRemainder.toFixed(2)} vs ${openRemainder.toFixed(2)})`)
assert.deepEqual(await pose(cue('surprised'), true), await pose({}, true))
assert.ok((await pose(cue('smile')))[4] > rest[4])
// A neutral CUDA packet still permits expression at the corners of the lips.
const gpu = new Uint8Array(523).fill(128)
gpu[0] = 0
// Project the nose onto the brow line to distinguish a turn from a tilt
// or a sideways shift of the entire portrait.
async function speechTurn(volume, mode, reduced = false) {
  const offsets = []
  for (const t of [800,1880]) {
    await pose(ms => ({speaking:true, pose:gpu, volume:ms>=280 ? volume : 0, mode}),reduced,t)
    assert.equal(mouthVisible,false)
    assert.equal(face.getX(543),rest[8])
    const [[x,y],[u,v],[a,b]] = [105,334,1].map(i => {
      const scale = 1-face.getZ(i)/2250
      return [(face.getX(i)+35)/scale,(face.getY(i)-78)/scale]
    })
    offsets.push(((a-x)*(u-x)+(b-y)*(v-y))/((u-x)**2+(v-y)**2))
  }
  return Math.abs(offsets[0]-offsets[1])
}
const arc = await speechTurn(.7)
assert.ok(arc>.015 && arc<.05)
assert.ok(await speechTurn(.28)>.012) // A quieter phrase still has a turn.
assert.ok(await speechTurn(0)<.01 && await speechTurn(.7,'calm')<.01)
assert.equal(await speechTurn(.7,'conversation',true),0)
const talking = await pose({pose:gpu, ...cue('smile')})
assert.ok(talking[4] > rest[4])
// A slight change of yaw can round the projected Float32 gap differently.
assert.ok(Math.abs(talking[6]-rest[6]) < .0001)
const closed = await pose({speaking:true, pose:gpu, ...cue('surprised')}, false, 400)
assert.ok(Math.abs(closed[6]) < 1)
// play() marks speech as scheduled before either the meter or CUDA moves.
const vowel = gpu.slice()
const fullyLit = () => shade.array.every((v,i)=>v===(i%2 ? 0 : 1))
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
  assert.ok(Math.abs(reaction[6]-normal[6])<1 && fullyLit())
}
let time = 100
globalThis.performance = { now:() => time }
const scene = await createCamille({clientHeight:480})
const voice = {speaking:true,volume:.4,vowel:.4,pose:gpu}
assert.equal(scene.update(voice), true)
assert.equal(scene.update(voice), undefined)
time += 40
assert.equal(scene.update({...voice,pose:gpu.subarray(1)}), false)
// At 72 Hz a fixed 28 ms gate consumes three ticks and undershoots 25 fps.
// Avoid redundant draws on fast panels while still delivering each new pose.
for (const hz of [60,72,90,120]) {
  time = 100
  const model = await createCamille({clientHeight:480})
  let drawn = -1, count = 0
  for (let i=0; i*1000/hz<1840; i++) {
    time = 100+i*1000/hz
    const due = Math.floor((time-100)/40)
    if (model.update({...voice,heldPose:drawn===due})) {
      assert.equal(due,++drawn,`pose at ${hz} Hz`)
      count++
    }
  }
  assert.equal(count,46)
}
// A raised, open corner must still have a recessed surface behind it.
await pose({speaking:true,volume:.3,...cue('smile')})
assert.ok(arch.getY(15) > face.getY(415) && arch.getZ(15) < face.getZ(415))
assert.ok(fullyLit())
// Match kernel.js half-pixel XYZ packing, including jaw depth independent of
// protrusion. At the same jaw opening a rounded vowel covers the incisors.
function packet(jaw, round) {
  const values = [255*jaw]
  for (let i=0; i<468*7; i+=7) {
    const [u,v,,,dx,dy,dz] = mesh.vertices.slice(i,i+7)
    if (v<700) continue
    const x=u-555, y=v-779
    const lip = round*Math.max(0,1-(x/141)**2-(y/69)**2)
    for (const delta of [jaw*dx-.42*x*lip,-jaw*dy+.16*y*lip,jaw*dz+22*lip]) values.push(128+2*delta)
  }
  return new Uint8ClampedArray(values)
}
// An expression may precede the audio. It cannot open the mouth on its
// own or replace a vowel once the first GPU packet arrives.
for (const [at,lead] of [[400,0],[400,650],[1120,1084]]) {
  async function reaction(expression, mode) {
    const p = await pose(ms => ({...cue(expression),mode,
      ...(ms>=lead ? {speaking:true,volume:.4,pose:packet(.6,.05)} : {})}),false,at)
    assert.equal(mouthVisible,at>=lead)
    const mean = (a,b) => (face.getY(a)+face.getY(b))/2
    return {corners:mean(61,291)-mean(13,14),brows:mean(107,336)-mean(105,334),eyes:p[5],gap:p[6]}
  }
  const plain = await reaction('neutral'), warm = await reaction('smile')
  const amused = await reaction('amused'), soft = await reaction('sympathetic')
  assert.ok(soft.corners<plain.corners-3 && soft.brows>plain.brows+3)
  assert.ok(amused.corners>plain.corners+6)
  if (at===400) assert.ok(amused.eyes<warm.eyes-1)
  for (const p of [amused,soft]) assert.ok(Math.abs(plain.gap-p.gap)<1)
  assert.ok((await reaction('sympathetic','calm')).brows<soft.brows)
  assert.deepEqual(await reaction('unknown'),plain)
}
for (const name of ['amused','sympathetic']) assert.deepEqual(await pose(cue(name),true),await pose({},true))
// Late first syllables retain a softer contour, without restarting the
// amused eye squeeze or changing the speech-driven lip opening.
for (const lead of [848+220,1601+60,1601+220]) {
  const frame = ms => ms>=lead ? {speaking:true,volume:.4,pose:packet(.6,.05)} : {}
  const at = Math.ceil((lead+160)/40)*40
  const plain = await pose(frame,false,at)
  const held = expression => pose(ms => ({...frame(ms),cue:{expression,gesture:'none',at:0,until:lead+320}}),false,at)
  const warm = await held('smile'), amused = await held('amused'), soft = await held('sympathetic')
  assert.ok(warm[4]>plain[4]+5 && soft[4]<plain[4]-3 && soft[1]>plain[1]+3)
  assert.deepEqual(amused,warm)
  assert.ok(Math.abs(plain[6]-soft[6])<1 && Math.abs(plain[6]-warm[6])<1)
}
const waiting = {cue:{expression:'smile',gesture:'none',at:0,until:2200}}
assert.ok((await pose(waiting,false,2000))[4] > (await pose({},false,2000))[4]+5)
assert.ok(Math.abs((await pose(waiting,false,3200))[4]-(await pose({},false,3200))[4])<1)
assert.deepEqual(await pose(waiting,true,1800),await pose({},true,1800))
const rounded = {speaking:true,pose:packet(.35,.8)}
await pose({})
assert.ok(material.neutral.value>.95)
await pose({speaking:true,pose:packet(.35,0)})
assert.equal(material.rounded.value,0)
assert.ok(archUV.getY(42)*1402<780) // visible incisor
const fixedTooth = archUV.getY(42)
const aperture = face.getY(81)-face.getY(178)
assert.ok(aperture>8)
await pose(rounded)
assert.ok(material.rounded.value>.95 && tongueUV.getY(42)*1402>785)
assert.ok(shade.getY(110)>shade.getY(42) && shade.getX(42)<.01)
const rim = mesh.vertices.length/7
assert.ok(face.getY(rim+4)-face.getY(rim+5)>aperture/2)
assert.ok(Math.abs(face.getY(rim+2)-face.getY(rim+3))<.01)
assert.ok(Math.abs(face.getY(81)-face.getY(178)-aperture)<1)
// View the pursed corners through the camera, including a tilted head.
// The side tangent should turn by less than 60 degrees at contact.
const project = i => [(face.getX(i)+35)/(1-face.getZ(i)/2250),(face.getY(i)-78)/(1-face.getZ(i)/2250)]
function checkCorners() {
  for (const [tip,edge] of [[rim+2,rim+18],[rim+14,rim+20]]) {
    const [x,y] = project(tip)
    const [a,b] = project(edge), [c,d] = project(edge+1)
    assert.ok((a-x)*(c-x)+(b-y)*(d-y)<-.5*Math.hypot(a-x,b-y)*Math.hypot(c-x,d-y))
  }
}
let gap = 0
for (const [jaw,round] of [[.612,.734],[.673,.783],[.677,.713]]) {
  await pose({speaking:true,pose:packet(jaw,round),...cue('curious')})
  checkCorners()
  const height = face.getY(rim+8)-face.getY(rim+9)
  assert.ok(height>=gap)
  gap = height
}
// The fallback now only purses a small opening, so the corner cases above stay on
// packet-driven poses where a rounded vowel is known.
await pose({speaking:true,pose:packet(0,0),...cue('curious')})
assert.equal(mouthVisible,false)
// 25 fps /a/ to /o/ to /m/: no sliding incisors or delayed closure.
const transition = ms => {
  const k = Math.max(0,(ms-400)/200)
  return {speaking:true,pose:k>1 ? gpu : packet(.82-.37*k,.71*k)}
}
let previous = 1
for (let ms=400;ms<=600;ms+=40) {
  await pose(transition,false,ms)
  assert.equal(archUV.getY(42),fixedTooth)
  const visibility = shade.getX(42)
  assert.ok(visibility<=previous && previous-visibility<.4)
  previous = visibility
}
assert.ok(previous<.01)
// A barely parted jaw must not flash the incisors through the lip seam.
const teeth = () => { let peak = 0; for (let i=0;i<shade.count;i++) peak = Math.max(peak, shade.getX(i)); return peak }
await pose({speaking:true,pose:packet(.06,0)})
assert.ok(teeth() < .25)
await pose({speaking:true,pose:packet(.3,0)})
assert.ok(teeth() > .9)
await pose(transition,false,640)
assert.equal(mouthVisible,false)
assert.equal(material.rounded.value,0)
// The pursed crop only covers a small, dark opening; an open vowel keeps the incisors.
await pose({speaking:true,volume:.5,vowel:.08,spread:.34})
assert.ok(material.rounded.value>.9)
await pose({speaking:true,volume:.6,vowel:1,spread:.08})
assert.ok(material.rounded.value<.1)
// A mid-syllable jump in loudness must not swap the two photographed mouths in one frame.
{
  const scene = await createCamille({clientHeight:480})
  let now = 0
  const leaving = new Map()
  globalThis.performance = {now:() => now}
  globalThis.matchMedia = () => ({matches:false})
  for (now=40; now<=320; now+=40) scene.update({speaking:true, listening:false, volume:.5, vowel:.1, spread:.34, userVoice:0})
  const covered = material.rounded.value
  for (; now<=720; now+=40) {
    scene.update({speaking:true, listening:false, volume:1, vowel:1, spread:.1, userVoice:0})
    leaving.set(now-320, material.rounded.value)
  }
  assert.ok(covered > .9)
  assert.ok(leaving.get(40) > .4, `the crop left at ${leaving.get(40)} one frame in`)
  assert.ok(material.rounded.value < .1)
}
globalThis.missingAtlas = true
await pose(rounded)
assert.equal(material.rounded.value,0)
assert.equal(shade.getX(42),1)
globalThis.missingAtlas = false
assert.ok((await pose(cue('nod'), false, 160))[3] < (await pose({}, false, 160))[3])
assert.deepEqual(await pose(cue('curious'), true), await pose({}, true))
await pose({cue:{expression:'smile',gesture:'wave',at:0}})
assert.equal(handVisible, true)

// The viewer-left shoulder drives the tutor's right arm through a turn.
const sign = {cue:{gesture:'two',at:0}}
const quiet = await pose(sign)
const wristX = wrist.x
const response = await pose({...sign,userVoice:.4})
const travel = wrist.x-wristX
assert.ok(travel>0 && travel<response[7]-quiet[7])
await pose({...sign,mode:'calm'})
const quietWrist = wrist.x
await pose({...sign,userVoice:.4,mode:'calm'})
assert.ok(wrist.x>quietWrist && wrist.x-quietWrist<travel)
await pose(sign,true)
const fixed = wrist
await pose({...sign,userVoice:.4,speaking:true,volume:.8},true)
assert.deepEqual(wrist,fixed)

// A bilabial stop has to close the lips, so a quiet frame shuts them faster than
// a loud frame opens them. Both runs use the same 80 ms window.
{
  const aperture = () => face.getY(13) - face.getY(14)
  const run = async steps => {
    const scene = await createCamille({ clientHeight:480 })
    globalThis.performance = { now:() => 0 }
    globalThis.matchMedia = () => ({ matches:false })
    let now = 0
    globalThis.performance = { now: () => now }
    for (const step of steps) { now += 40; scene.update(step) }
    return aperture()
  }
  const loud = { speaking:true, listening:false, volume:.9, vowel:1, spread:.4, userVoice:0 }
  const quiet = { speaking:false, listening:false, volume:.9, vowel:1, spread:.4, userVoice:0 }
  const wide = await run(Array(10).fill(loud))
  const shut = await run([...Array(10).fill(loud), ...Array(2).fill(quiet)])
  const opened = await run(Array(2).fill(loud))
  // A shared damping rate would leave ~13% of the aperture; closing in 80 ms leaves ~3%.
  assert.ok(shut < wide * .05, `two quiet frames left ${Math.round(shut)} of ${Math.round(wide)}`)
  assert.ok(opened > wide * .6, `two loud frames reached only ${Math.round(opened)} of ${Math.round(wide)}`)
  // A loud nasal /m/ is dark with no low-harmonic gap, so the lips stay shut even
  // though the meter is high; a bright closed vowel still parts them a little.
  const nasal = await run(Array(10).fill({ speaking:true, listening:false, volume:.9, vowel:0, spread:.2, userVoice:0 }))
  const bright = await run(Array(10).fill({ speaking:true, listening:false, volume:.9, vowel:0, spread:.7, userVoice:0 }))
  assert.ok(nasal < bright * .35, `nasal opened ${Math.round(nasal)} against a bright ${Math.round(bright)}`)
}

// Goal 1: Listening reactions (nod, warm smile, brow lift) align to mic and caption
// pauses, distinguish questions from statements, and never overlap with speaking.
{
  const meanY = (a, b) => (face.getY(a) + face.getY(b)) / 2
  const sample = async (input, until = 2000, reduced = false) => {
    let now = 0
    globalThis.performance = { now: () => now }
    globalThis.matchMedia = () => ({ matches: reduced })
    const s = await createCamille({ clientHeight: 480 })
    const frames = []
    for (now = 40; now <= until; now += 40) {
      s.update({ volume: 0, vowel: .4, listening: true, ...input(now) })
      frames.push({
        now,
        nod: face.getY(1) - meanY(234, 454),
        corners: meanY(61, 291) - meanY(13, 14),
        brows: meanY(65, 295) - meanY(159, 386),
        tilt: face.getY(234) - face.getY(454),
        mouth: mouthVisible,
      })
    }
    return frames
  }
  const at = (frames, ms) => frames.find(f => f.now === ms)
  const idle = await sample(() => ({}), 2200)

  // Mic pause after user utterance produces nod + smile + brow lift with closed mouth.
  const micPause = await sample(ms => ({ userVoice: ms <= 900 ? .45 : 0 }), 2200)
  assert.ok(at(micPause, 1360).nod < at(idle, 1360).nod - 5, 'mic pause triggers a nod')
  assert.ok(at(micPause, 1600).corners > at(idle, 1600).corners + 3, 'mic pause adds a listening smile')
  assert.ok(at(micPause, 1600).brows > at(idle, 1600).brows + 2, 'mic pause lifts eyebrows')
  assert.equal(at(micPause, 1360).mouth, false)
  assert.deepEqual(
    await sample(ms => ({ userVoice: ms <= 900 ? .45 : 0 }), 1600, true),
    await sample(() => ({}), 1600, true),
  )

  // Caption pause triggers reaction even without mic voice; '?' raises brows and tilts more.
  const stmt = await sample(ms => ({ userCaption: ms >= 600 ? { text: 'Je vais bien.', at: 600 } : undefined }), 1600)
  const quest = await sample(ms => ({ userCaption: ms >= 600 ? { text: 'Ça va ?', at: 600 } : undefined }), 1600)
  assert.ok(at(stmt, 960).nod < at(idle, 960).nod - 4, 'caption punctuation break triggers nod')
  assert.ok(at(stmt, 1120).corners > at(idle, 1120).corners + 3, 'caption break adds smile')
  assert.ok(at(stmt, 1120).brows > at(idle, 1120).brows + 2, 'caption break lifts brows')
  assert.ok(at(quest, 1120).brows > at(stmt, 1120).brows + 1, 'question caption raises brows further')
  assert.ok(Math.abs(at(quest, 1120).tilt - at(idle, 1120).tilt) > Math.abs(at(stmt, 1120).tilt - at(idle, 1120).tilt) + 3)

  // Speaking suppresses new listening reactions and stale captions from during speech.
  const speakPlain = await sample(ms => ms < 1400 ? { speaking: true, listening: true, volume: .4 } : { listening: true }, 2000)
  const speakCap = await sample(ms => ms < 1400
    ? { speaking: true, listening: true, volume: .4, userVoice: .45, userCaption: ms >= 400 ? { text: 'Bonjour ?', at: 400 } : undefined }
    : { listening: true, userCaption: { text: 'Bonjour ?', at: 400 } }, 2000)
  assert.deepEqual(speakCap, speakPlain)

  // An active pause reaction rapidly yields once Camille begins speaking.
  const capThenSpeak = await sample(ms => ms < 960
    ? { userCaption: ms >= 600 ? { text: 'Ça va ?', at: 600 } : undefined }
    : { speaking: true, listening: false, volume: .4 }, 1400)
  const idleThenSpeak = await sample(ms => ms < 960
    ? {} : { speaking: true, listening: false, volume: .4 }, 1400)
  assert.ok(at(capThenSpeak, 920).nod < at(idleThenSpeak, 920).nod - 5)
  assert.ok(Math.abs(at(capThenSpeak, 1160).nod - at(idleThenSpeak, 1160).nod) < .2)
  assert.ok(Math.abs(at(capThenSpeak, 1160).corners - at(idleThenSpeak, 1160).corners) < .2)
  assert.ok(Math.abs(at(capThenSpeak, 1160).brows - at(idleThenSpeak, 1160).brows) < .2)
}

// Goal 2: Deterministic idle micro-movements (breathing, subtle head sway, 2D gaze, blinks).
{
  const trace = async (until = 10000) => {
    let now = 0
    globalThis.performance = { now: () => now }
    globalThis.matchMedia = () => ({ matches: false })
    const s = await createCamille({ clientHeight: 480 })
    const out = []
    for (now = 40; now <= until; now += 40) {
      s.update({ volume: 0, vowel: .4, listening: true })
      out.push({
        now,
        eyeX: face.getX(385),
        eyeY: face.getY(385),
        shY: face.getY(520),
        shZ: face.getZ(520),
        wallX: face.getX(543),
        nod: face.getY(1) - (face.getY(234) + face.getY(454)) / 2,
        tilt: face.getY(234) - face.getY(454),
        blink: material.blink.value,
      })
    }
    return out
  }
  const runA = await trace(), runB = await trace()
  // Fully deterministic hash-based idle motion including subsequent blinks (no Math.random).
  assert.deepEqual(runA, runB)
  const span = arr => Math.max(...arr) - Math.min(...arr)
  const shYSpan = span(runA.map(f => f.shY))
  const shZSpan = span(runA.map(f => f.shZ))
  const nodSpan = span(runA.map(f => f.nod))
  const tiltSpan = span(runA.map(f => f.tilt))
  assert.ok(shYSpan > 4 && shYSpan < 24, `breathing shoulder Y span (${shYSpan.toFixed(2)})`)
  assert.ok(shZSpan > 3 && shZSpan < 24, `breathing chest Z span (${shZSpan.toFixed(2)})`)
  assert.ok(nodSpan > 4 && nodSpan < 26, `idle head pitch sway stays subtle (${nodSpan.toFixed(2)})`)
  assert.ok(tiltSpan > 6 && tiltSpan < 38, `idle head roll sway stays subtle (${tiltSpan.toFixed(2)})`)
  assert.equal(span(runA.map(f => f.wallX)), 0, 'studio wall stays pinned during idle motion')
  // Human-frequency 2D gaze: multiple horizontal and vertical fixational shifts in 10 s.
  let saccadesX = 0, saccadesY = 0, lastAt = -1000
  for (let i = 1; i < runA.length; i++) {
    if (runA[i].blink > .05 || runA[i - 1].blink > .05) continue
    const dx = Math.abs(runA[i].eyeX - runA[i - 1].eyeX)
    const dy = Math.abs(runA[i].eyeY - runA[i - 1].eyeY)
    if ((dx > .7 || dy > .3) && runA[i].now - lastAt > 240) {
      if (dx > .7) saccadesX++
      if (dy > .3) saccadesY++
      lastAt = runA[i].now
    }
  }
  assert.ok(saccadesX >= 5 && saccadesX <= 16, `horizontal saccades in 10s (${saccadesX})`)
  assert.ok(saccadesY >= 4 && saccadesY <= 16, `vertical gaze shifts in 10s (${saccadesY})`)
}

// Goal 3: Expression transitions use eased S-curves rather than linear or abrupt step-damp jumps.
{
  const runCorners = async input => {
    let now = 0
    globalThis.performance = { now: () => now }
    globalThis.matchMedia = () => ({ matches: false })
    const s = await createCamille({ clientHeight: 480 })
    const out = []
    for (now = 40; now <= 1720; now += 40) {
      s.update({ volume: 0, vowel: .4, listening: true, ...input(now) })
      out.push((face.getY(61) + face.getY(291)) / 2 - (face.getY(13) + face.getY(14)) / 2)
    }
    return out
  }
  const base = await runCorners(() => ({}))
  const smiling = await runCorners(() => ({ cue: { expression: 'smile', gesture: 'none', at: 0, until: 1200 } }))
  const curve = smiling.map((v, i) => v - base[i])
  const onsetSteps = curve.slice(0, 8).map((v, i) => i ? v - curve[i - 1] : v)
  assert.ok(onsetSteps[3] > onsetSteps[0] * 2, `smile eases in (${onsetSteps.map(v => v.toFixed(2))})`)
  assert.ok(onsetSteps[3] > onsetSteps[7] * 2, `smile eases out at peak (${onsetSteps.map(v => v.toFixed(2))})`)
  // Release after 1200 ms (index 29 -> 1200 ms): initial release step is smaller than mid-release step.
  const rel0 = curve[29] - curve[30]
  const relMid = curve[34] - curve[35]
  assert.ok(rel0 > 0 && relMid > rel0 * 2, `smile release eases out (${rel0.toFixed(2)} -> ${relMid.toFixed(2)})`)

  // GPU rounded-lip coverage uses smoothstep easing instead of a linear ramp.
  await pose({ speaking: true, pose: packet(.5, .2) })
  const lowRound = material.rounded.value
  await pose({ speaking: true, pose: packet(.5, .4) })
  const midRound = material.rounded.value
  await pose({ speaking: true, pose: packet(.5, .6) })
  const highRound = material.rounded.value
  assert.ok(midRound - lowRound > lowRound * 1.2 && highRound > midRound, `rounded coverage eases (${lowRound.toFixed(3)}, ${midRound.toFixed(3)}, ${highRound.toFixed(3)})`)
}

// Goal 4: Wide mouth opening keeps upper lip edge off the incisors, clamps lower lateral
// cavity UVs inside the oral interior, and feeds jaw + grid into the mouth shader.
{
  await pose({ speaking: true, pose: packet(1, 0) })
  assert.ok(articulationUV.getY(13) < 765, `upper inner lip stays above incisors (${articulationUV.getY(13)})`)
  assert.ok(mouthMaterial.uniforms.jaw === material.jaw, 'mouth shader shares live jaw uniform')
  assert.equal(archGrid.count, archUV.count)
  assert.match(mouthMaterial.fragmentShader, /upperShadow/)
  assert.match(mouthMaterial.fragmentShader, /cavityDepth/)
  // Lateral lower cavity rows (|x| >= 48, row >= 6) must curve upward inside the mouth bowl.
  const centerBottomY = archUV.getY(8 * 17 + 8) * 1402
  const sideBottomY = archUV.getY(8 * 17 + 13) * 1402
  assert.ok(centerBottomY <= 815, `center bottom stays on tongue (${centerBottomY.toFixed(1)})`)
  assert.ok(sideBottomY < centerBottomY - 12, `lateral bottom stays off lower lip (${sideBottomY.toFixed(1)} vs ${centerBottomY.toFixed(1)})`)
}

// Goal 5: Neck and head kinematics stay anchored across pitch/yaw/roll, listening
// tilts, and simultaneous speaking (jaw + emphasis + posture + head motion) without
// floating-neck overshoot, shoulder seesaw, or folded neck/hair-halo triangles.
{
  const proj2d = () => {
    const out = new Array(face.count)
    for (let i = 0; i < face.count; i++) {
      const s = 1 - face.getZ(i) / 2250
      out[i] = [(face.getX(i) + 35) / s, (face.getY(i) - 78) / s]
    }
    return out
  }
  const triArea = (p, a, b, c) =>
    0.5 * ((p[b][0] - p[a][0]) * (p[c][1] - p[a][1]) - (p[b][1] - p[a][1]) * (p[c][0] - p[a][0]))
  const overshoot = (v, a, b) => Math.max(0, Math.min(a, b) - v, v - Math.max(a, b))
  const dist3 = (a, b) => Math.hypot(
    face.getX(a) - face.getX(b), face.getY(a) - face.getY(b), face.getZ(a) - face.getZ(b))

  const restScene = async () => {
    await pose({ listening: false }, false, 40)
    return {
      p: proj2d(),
      glasses: [[33, 133], [362, 263], [133, 362], [33, 263]].map(([a, b]) => dist3(a, b)),
    }
  }
  const base = await restScene()

  async function inspectSequence(input, until = 3600) {
    let now = 0
    globalThis.performance = { now: () => now }
    globalThis.matchMedia = () => ({ matches: false })
    const s = await createCamille({ clientHeight: 480 })
    let maxFloatY = 0, maxFloatX = 0, maxSeesaw = 0, minGapCM = 9, maxGlassErr = 0, flips = 0
    const restGapCM = base.p[152][1] - base.p[513][1]
    for (now = 40; now <= until; now += 40) {
      s.update({ volume: 0, vowel: .4, listening: true, ...input(now) })
      const p = proj2d()
      const dy = i => p[i][1] - base.p[i][1]
      const dx = i => p[i][0] - base.p[i][0]
      maxFloatY = Math.max(maxFloatY, overshoot(dy(513), dy(152), dy(531)), overshoot(dy(516), dy(152), dy(531)))
      maxFloatX = Math.max(maxFloatX, overshoot(dx(513), dx(152), dx(531)), overshoot(dx(516), dx(152), dx(531)))
      maxSeesaw = Math.max(maxSeesaw, Math.abs(dy(520) - dy(521)))
      minGapCM = Math.min(minGapCM, (p[152][1] - p[513][1]) / restGapCM)
      for (const [k, [a, b]] of [[33, 133], [362, 263], [133, 362], [33, 263]].entries()) {
        maxGlassErr = Math.max(maxGlassErr, Math.abs(dist3(a, b) / base.glasses[k] - 1))
      }
      for (let t = 0; t < mesh.indices.length; t += 3) {
        const a = mesh.indices[t], b = mesh.indices[t + 1], c = mesh.indices[t + 2]
        if (a < 468 && b < 468 && c < 468) continue
        const a0 = triArea(base.p, a, b, c)
        if (Math.abs(a0) < 4) continue
        if (triArea(p, a, b, c) / a0 <= 0) flips++
      }
      assert.equal(face.getX(543), rest[8], 'studio wall stays pinned across neck/head motion')
    }
    return { maxFloatY, maxFloatX, maxSeesaw, minGapCM, maxGlassErr, flips }
  }

  // Speaking with oscillating jaw + emphasis + posture shifts + head motion (audio fallback & GPU).
  const audioSpeech = await inspectSequence(ms => {
    const t = ms / 1000
    return {
      speaking: true, listening: false,
      volume: .55 + .45 * Math.abs(Math.sin(t * 4.2)),
      vowel: .15 + .85 * (.5 + .5 * Math.sin(t * 11.5)),
      spread: .45 + .25 * Math.cos(t * 7),
      voiced: 1,
    }
  })
  const gpuSpeech = await inspectSequence(ms => {
    const t = ms / 1000
    const j = .1 + .9 * (.5 + .5 * Math.sin(t * 11))
    return { speaking: true, listening: false, volume: .85, pose: packet(j, .2 * (1 - j)) }
  })
  const extremeRollSpeak = await inspectSequence(ms => ({
    speaking: true, listening: false, volume: .95,
    vowel: (ms % 400) < 200 ? .95 : .1, spread: .5, voiced: 1,
    cue: { expression: ms < 1400 ? 'surprised' : ms < 2600 ? 'curious' : 'nod', gesture: 'none',
      at: ms < 1400 ? 0 : ms < 2600 ? 1400 : 2600, until: 4000 },
  }))
  const listenReact = await inspectSequence(ms => ({
    listening: true,
    userVoice: (ms % 1800) < 900 ? .45 : 0,
    userCaption: ms >= 900 && ms < 1000 ? { text: 'Comment ça va ?', at: 900 } : undefined,
  }), 2400)

  for (const [label, r] of [['audio', audioSpeech], ['gpu', gpuSpeech], ['extreme', extremeRollSpeak], ['listen', listenReact]]) {
    assert.equal(r.flips, 0, `${label}: no flipped neck/hair/halo triangles (${r.flips})`)
    assert.ok(r.maxFloatY < 4.5, `${label}: neck stays anchored vertically between chin and chest (${r.maxFloatY.toFixed(2)})`)
    assert.ok(r.maxFloatX < 6, `${label}: neck stays anchored horizontally between chin and chest (${r.maxFloatX.toFixed(2)})`)
    assert.ok(r.maxSeesaw < 14, `${label}: shoulders stay grounded without roll seesaw (${r.maxSeesaw.toFixed(1)})`)
    assert.ok(r.minGapCM > .55, `${label}: chin-to-mid-neck gap avoids submental crush (${r.minGapCM.toFixed(2)})`)
    assert.ok(r.maxGlassErr < .01, `${label}: glasses remain rigid (${r.maxGlassErr.toFixed(4)})`)
  }

  // Upper-front neck (513) yields gently downward with wide jaw opening while shoulders stay unaffected.
  await pose({ speaking: true, listening: false, volume: .5, pose: packet(0, 0) }, false, 400)
  const closedNeckY = face.getY(513), closedShldY = face.getY(520)
  await pose({ speaking: true, listening: false, volume: .5, pose: packet(1, 0) }, false, 400)
  const openNeckY = face.getY(513), openShldY = face.getY(520)
  assert.ok(closedNeckY - openNeckY > 5 && closedNeckY - openNeckY < 16,
    `upper neck yields smoothly with jaw (${(closedNeckY - openNeckY).toFixed(2)})`)
  assert.ok(Math.abs(closedShldY - openShldY) < .01, 'jaw opening does not move shoulders')

  // Head roll keeps full liveliness while shoulders stay calm (no 60+ unit seesaw).
  await pose(cue('surprised'), false, 400)
  const headTilt = Math.abs(face.getY(234) - face.getY(454) - (base.p[234][1] - base.p[454][1]))
  const shldTilt = Math.abs(face.getY(520) - face.getY(521) - (base.p[520][1] - base.p[521][1]))
  assert.ok(headTilt > 55, `head roll retains full expressiveness (${headTilt.toFixed(1)})`)
  assert.ok(shldTilt < headTilt * .22, `shoulders stay calm under head roll (${shldTilt.toFixed(1)} vs ${headTilt.toFixed(1)})`)
}
