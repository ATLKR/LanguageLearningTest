import * as THREE from 'three'
import face from './camille.json' with { type: 'json' }
import { createHand } from './hand.js'

// The exposures of the original character are already lit. Calibrate them
// to the original face mesh so the Colab lip coordinates stay unchanged.
const width = 1122, height = 1402, distance = 2250
const { sin, exp, PI } = Math
const { damp, smoothstep } = THREE.MathUtils
// A hash instead of Math.random: the eye walk never repeats, and the mesh
// tests stay reproducible.
const wobble = n => { const s = sin(n*127.1)*43758.5453; return s - Math.floor(s) }
const ease = x => x * x * (3 - 2 * x)
const ramp = (v, to, up, down, dt) => to > v ? Math.min(to, v + dt / up) : Math.max(to, v - dt / down)
const captionPauseRe = /[.!?…,;:]\s*$/, captionQuestionRe = /\?\s*$/
const vertexShader = `
  uniform float blink;
  attribute vec2 articulation;
  attribute float depth, lidTravel;
  varying float referenceW, lowerRise;
  varying vec2 resting, talking;
  void main() {
    referenceW = depth;
    // Keep the iris at its original scale as the eyelid moves across it.
    resting = (uv + vec2(0., blink*lidTravel))*depth;
    lowerRise = max(0., -blink*lidTravel)*depth;
    talking = articulation*depth;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }
`
const fragmentShader = `
  uniform sampler2D portrait, expression, atlas;
  uniform float blink, jaw, neutral, rounded;
  varying vec2 resting, talking;
  varying float referenceW, lowerRise;
  void main() {
    vec2 p = resting/referenceW, detailUV = talking/referenceW;
    // Keep the lower waterline attached to its rising mesh. Compensating
    // both lids like the stationary iris leaves a bright line at contact.
    vec2 source = p + vec2(0.,lowerRise/referenceW);
    vec2 studio = mat2(.758765,-.001264,.000559,.7463547)*source + vec2(227.633566,163.0555);
    vec4 skin = texture2D(portrait, studio / 1254.);
    float lips = 1. - smoothstep(.82, 1.2, length((p - vec2(555.,780.)) / vec2(135.,61.)));
    float blend = lips * smoothstep(.04,.42,jaw);
    // Adjacent native-resolution crops from the studio camera. Register the
    // lip seam on the resting mesh, leaving the nose, glasses and chin alone.
    vec2 crop = studio - vec2(484.,648.);
    float cheeks = (1.-smoothstep(.68,1.,length((crop-vec2(161.,94.))/vec2(147.,83.))))
      * smoothstep(33.,63.,crop.y);
    if (cheeks>0. && (neutral>0. || rounded>0.)) {
      float x = p.x - 555.;
      float y = p.y - 778. + .11*x + .00116*x*x;
      vec2 rest = vec2(161.+.75*x, 93.7-.061*x-.00021*x*x+.75*y);
      vec2 quiet = mix(crop,rest,lips);
      // The atlas crop is coarser than the portrait, so it only takes over as the lips part.
      float opening = smoothstep(.02,.2,jaw);
      skin.rgb = mix(skin.rgb,texture2D(atlas,quiet/vec2(640.,192.)).rgb*.87,neutral*cheeks*opening);
      if (rounded>0.) {
        // Sample each lip on its own side of the photographed opening.
        float rim = 1.-smoothstep(.63,1.,length(vec2(x/37.,y/27.)));
        float side = smoothstep(-2.,22.,detailUV.y-p.y)*2.-1.;
        vec2 pursed = vec2(481.+.59*x,107.-.055*x+.94*y+6.*rim*side);
        // Blend light, never interpolate across the two different chin folds.
        skin.rgb = mix(skin.rgb,texture2D(atlas,pursed/vec2(640.,192.)).rgb*.91,rounded*cheeks*lips);
        blend *= 1.-rounded;
      }
    }
    if (blink > 0. && p.y < 620.) {
      // The two lash arcs differ in the closed-eye exposure. Track their
      // leading edge, keeping a narrow transition over the uncovered iris.
      bool left = p.x < 530.;
      vec2 q = p - (left ? vec2(421.,538.) : vec2(641.,525.));
      float curve = .004*q.x*q.x;
      float lash = (left ? 26. - .12*q.x : 30. + .058*q.x) - curve;
      float edge = mix(-15. + 2.*curve, 16. - curve, blink) - .08*q.x;
      float mask = 1. - smoothstep(.71,1.,length(q/vec2(71.,41.)));
      // The descending lid shades the exposed eye up to the lower lash arc.
      float aperture = 1. - smoothstep(12.,19.,q.y + curve + .08*q.x);
      skin.rgb *= 1. - .65*blink*mask*aperture;
      blend = mask * smoothstep(0.,.2,blink) * (1. - smoothstep(4.,8.,q.y-edge));
      detailUV.y = p.y + lash - edge;
    }
    vec4 detail = texture2D(expression, detailUV / vec2(1122.,1402.));
    gl_FragColor = mix(skin, detail, blend);
    #include <colorspace_fragment>
  }
`

export async function createCamille(canvas) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const loader = new THREE.TextureLoader()
  // The first frame needs the portrait only. The expression exposure is the
  // mouth interior; on emulated Slow 4G both textures together arrive at 10.4 s
  // while the portrait alone lands in about half that. A dark pixel stands in
  // until the real map arrives, like the articulation atlas below.
  // First frame: a compressed exposure of the same portrait (46 KB against
  // 149 KB) with identical pixel dimensions, so the shader's UV constant holds
  // and the full picture can replace it without moving a vertex.
  const portrait = await loader.loadAsync('./studio-lite.webp')
  portrait.flipY = false
  portrait.colorSpace = THREE.SRGBColorSpace
  const expression = new THREE.DataTexture(new Uint8Array([16, 11, 11, 255]), 1, 1)
  expression.colorSpace = THREE.SRGBColorSpace
  expression.needsUpdate = true
  const renderer = new THREE.WebGLRenderer({canvas, antialias:true})
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  const camera = new THREE.PerspectiveCamera(30, 1, 100, 7000)
  camera.position.set(-35,78,distance)
  const scene = new THREE.Scene()
  const uniforms = {portrait:{value:portrait}, expression:{value:expression}, blink:{value:0}, jaw:{value:0},
    atlas:{value:portrait}, neutral:{value:0}, rounded:{value:0}}
  // Optional on older deployments. Never delay first paint or voice startup.
  let disposed = false, ready = 0
  loader.loadAsync('./articulation.webp').then(map => {
    if (disposed || map.image.width!==640 || map.image.height!==192) return map.dispose()
    map.flipY = false
    map.colorSpace = THREE.SRGBColorSpace
    uniforms.atlas.value = map
  }, () => {}) // Keep the original exposure on fetch/decode failure.
  // The rest of the detail arrives after the face, in the order a learner would
  // notice it: sharpen the portrait, then the mouth interior behind the lips.
  const later = async (path, apply) => {
    const map = await loader.loadAsync('./' + path).catch(() => null)
    if (!map) return
    if (disposed) return map.dispose()
    map.flipY = false
    map.colorSpace = THREE.SRGBColorSpace
    apply(map)
  }
  void (async () => {
    await later('studio.webp', map => {
      uniforms.portrait.value = map
      if (uniforms.atlas.value === portrait) uniforms.atlas.value = map
    })
    await later('expression.webp', map => {
      uniforms.expression.value.dispose?.()
      uniforms.expression.value = map
    })
  })()
  const skin = new THREE.ShaderMaterial({uniforms, vertexShader, fragmentShader, side:THREE.DoubleSide})
  const shape = new THREE.BufferGeometry()
  const { vertices } = face, indices = face.indices.slice()
  const uv = [], articulation = [], points = []
  let packetSize = 1
  // MediaPipe 3D landmarks + fitted hair, shoulders and room. Per vertex:
  // x, y, depth, head influence in percent, three offsets for jaw opening.
  for (let i = 0; i < vertices.length; i += 7) {
    const [u,v,z,h,dx,dy,dz] = vertices.slice(i,i+7)
    // Extend only the stationary outer rim for the wider studio portrait.
    const x = !h && u===0 ? -296 : !h && u===width ? 1346 : u
    const y = !h && v===0 ? -212 : !h && v===height ? 1455 : v
    const scale = 1 - z / distance
    const lip = Math.max(0, 1 - ((x-555)/135)**2 - ((y-779)/62)**2)
    // Weights peak around each pupil and taper to zero before the glasses.
    const [cx,cy] = x < 530 ? [421,538] : [641,525]
    const eye = Math.max(0, 1 - ((x-cx)/45)**2 - ((y-cy)/26)**2)
    const lid = eye * Math.max(-1,Math.min(1,(cy-y)/12))
    const travel = 18*Math.max(0,1-((x-cx)/46)**2-((y-cy+11)/21)**2)
      - 4*Math.max(0,1-((x-cx)/46)**2-((y-cy-17)/12)**2)
    // Relax the lower lid beside the iris without enlarging the pupil.
    const open = lid + .125*Math.min(0,travel)*smoothstep(Math.abs(x-cx),3,24)
    const brow = Math.max(0, 1 - ((x-cx)/92)**2 - ((y-cy+65)/30)**2) * smoothstep(cy-y,44,55)
    const corner = Math.max(0,1-((Math.abs(x-555)-96)/78)**2-((y-768)/74)**2)
    const cheek = Math.max(0,1-((Math.abs(x-555)-138)/80)**2-((y-714)/67)**2)
    const upperCheek = cheek*(1-smoothstep(y,726,746))
    const chin = .28*dy*smoothstep(y,815,880)
    const rawH = h / 100
    // Regrade the neck and lower-hair transition so head rotation tapers smoothly
    // from chin (1.0) through mid-neck (~0.56) and collarbone (~0.18) to grounded
    // shoulders (~0.03), while keeping face (1.0), hair (0.96), upper halo and wall fixed.
    let headH = rawH, neckJaw = 0
    if (rawH > 0 && rawH < .9 && y > 910) {
      const neckCol = 1 - smoothstep(Math.abs(x - 555), 140, 340)
      const neckV = 1 - smoothstep(y, 920, 1105)
      headH = z > -220
        ? Math.min(.62, .03 + .72 * neckCol * neckV)
        : Math.min(.58, .40 + .22 * neckCol * neckV)
      if (z > -220) {
        neckJaw = .54 * (1 - smoothstep(Math.abs(x - 555), 40, 240)) * (1 - smoothstep(y, 945, 1085))
      }
    }
    const offset = i < 468*7 && y >= 700 ? packetSize : 0
    if (offset) packetSize += 3
    points.push({x:(x-width/2)*scale, y:(height/2-y)*scale, z, h:headH, rawH, neckJaw, dx, dy, dz,
      lip, offset, eye, lid, open, travel, brow, corner, cheek, upperCheek, chin, cx:cx-width/2})
    uv.push(x,y)
    articulation.push(x+dx,y+dy)
  }
  // Keep the upper inner lip edge on the lip interior rather than the top of the incisors.
  for (const i of [80,81,82,13,312,311,310]) articulation[i*2+1] -= 2.5
  // One inner rim on the same mesh. Pairs run from left to right along the
  // upper and lower lips. The extra faces collapse when the lips unround.
  const rim = [191,95,80,88,81,178,82,87,13,14,312,317,311,402,310,318,415,324]
  const surface = points.concat(rim.map(i=>points[i]))
  const corners = []
  for (let j=0;j<rim.length;j++) {
    const i = rim[j], end = points.length+j
    uv.push(uv[i*2],uv[i*2+1])
    articulation.push(articulation[i*2],articulation[i*2+1])
    if (j<2) continue
    const a = rim[j-2]
    if ([4,5,14,15].includes(j)) {
      const k = surface.length
      surface.push({z:(points[a].z+points[i].z)/2,travel:0})
      corners.push([a,i,end,k])
      indices.push(a,i,end, a,end,k, a,k,end-2)
    } else indices.push(a,i,end, a,end,end-2)
  }
  for (const [a,b] of corners) {
    for (const map of [uv,articulation]) {
      map.push((map[2*a]+map[2*b])/2,(map[2*a+1]+map[2*b+1])/2)
    }
  }
  const position = new THREE.Float32BufferAttribute(new Float32Array(surface.length * 3), 3)
  position.setUsage(THREE.DynamicDrawUsage)
  shape.setAttribute('position',position)
  shape.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2))
  shape.setAttribute('depth',new THREE.Float32BufferAttribute(surface.map(p => 1-p.z/distance),1))
  shape.setAttribute('lidTravel',new THREE.Float32BufferAttribute(surface.map(p => p.travel),1))
  shape.setAttribute('articulation',new THREE.Float32BufferAttribute(articulation,2))
  shape.setIndex(indices)
  scene.add(new THREE.Mesh(shape,skin))

  // A recessed curved dental arch. Upper teeth stay anchored while the tongue
  // follows the mandible. The lip aperture in the head mesh provides occlusion.
  const cavity = new THREE.PlaneGeometry(1,1,16,8)
  const inner = cavity.attributes.position
  // Keep both surfaces registered as the lips cover the incisors. Sliding
  // across the atlas moved a whole tooth in a single 40 ms GPU frame.
  const shade = new THREE.Float32BufferAttribute(new Float32Array(inner.count*2),2)
  const tongue = new THREE.Float32BufferAttribute(new Float32Array(inner.count*2),2)
  const grid = new THREE.Float32BufferAttribute(new Float32Array(inner.count*2),2)
  cavity.setAttribute('exposure',shade.setUsage(THREE.DynamicDrawUsage))
  cavity.setAttribute('tongue',tongue)
  cavity.setAttribute('grid',grid)
  const mouth = new THREE.Mesh(cavity, new THREE.ShaderMaterial({
    uniforms:{expression:uniforms.expression, jaw:uniforms.jaw},side:THREE.DoubleSide,
    vertexShader:`
      attribute vec2 tongue, exposure, grid;
      varying vec2 light, cavityPos;
      varying vec4 samples;
      void main() {
        samples = vec4(uv,tongue);
        light = exposure;
        cavityPos = grid;
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
      }`,
    fragmentShader:`
      uniform sampler2D expression;
      uniform float jaw;
      varying vec2 light, cavityPos;
      varying vec4 samples;
      void main() {
        vec3 teeth = texture2D(expression,samples.xy).rgb;
        vec3 tongue = texture2D(expression,samples.zw).rgb;
        float wide = smoothstep(.45,1.,jaw);
        // Soft upper-lip overhang shadow removes the bright gumline seam at wide/smiling openings.
        float upperShadow = mix(.42,1.,smoothstep(.10,.25,cavityPos.y));
        // Deepen the oral recess and lateral corners as the jaw opens wide so teeth and tongue stay crisp.
        float toothBand = smoothstep(.14,.24,cavityPos.y) * (1. - smoothstep(.34,.44,cavityPos.y));
        float recess = smoothstep(.34,.48,cavityPos.y) * (1. - smoothstep(.54,.76,cavityPos.y));
        float cornerShade = 1. - (.28 + .20*wide) * smoothstep(.38,.85,abs(cavityPos.x));
        float cavityDepth = 1. - (.18 + .28*wide) * recess;
        vec3 toothTone = mix(teeth, clamp((teeth - .22)*1.18 + .22, 0., 1.), .45*wide*toothBand);
        float lowerTongue = smoothstep(.38,.68,cavityPos.y);
        vec3 col = light.x*toothTone + light.y*tongue*mix(.65,1.,lowerTongue);
        gl_FragColor = vec4(col*upperShadow*cavityDepth*cornerShade,1.);
        #include <colorspace_fragment>
      }`
  }))
  for (let i=0; i<inner.count; i++) {
    const col = i%17, row = Math.floor(i/17)
    const x = (col-8)*12
    // Sample inside the mouth, past the red lip at either end of the arch.
    const arch = 764 - .08*x + .00065*x*x
    const rawY = arch + Math.max(5*smoothstep(Math.abs(x),40,72),(row-1)*8)
    // Keep lower lateral rows inside the oral cavity rather than the pink lower lip.
    const bowlMax = 814 - .08*x - .0048*x*x
    const y = row > 3 ? Math.min(rawY, Math.max(arch + 14, bowlMax)) : rawY
    cavity.attributes.uv.setXY(i,(554+x)/width,y/height)
    tongue.setXY(i,(554+.6*x)/width,(785+3*row)/height)
    grid.setXY(i,x/96,row/8)
  }
  scene.add(mouth)
  const hand = createHand(scene, renderer)
  // Fitted right shoulder on Camille's mesh (viewer left). Its neutral frame
  // includes the same camera offset as pose(), even when the head is still.
  const shoulderIndex = 520
  const shoulder = points[shoulderIndex], shoulderMotion = new THREE.Vector3()
  const shoulderRest = new THREE.Vector3(shoulder.x+camera.position.x*shoulder.z/distance,
    shoulder.y+camera.position.y*shoulder.z/distance,shoulder.z)
  const resize = new ResizeObserver(() => {
    if (!canvas.clientHeight) return
    camera.aspect = canvas.clientWidth / canvas.clientHeight
    const view = Math.min(1610,1570/camera.aspect)
    camera.fov = 360/PI * Math.atan(view/(2*distance))
    camera.updateProjectionMatrix()
    renderer.setSize(canvas.clientWidth,canvas.clientHeight,false)
  })
  resize.observe(canvas)
  const angle = new THREE.Euler(), rotation = new THREE.Quaternion()
  const pivot = new THREE.Vector3(-22,-65,-170), pt = new THREE.Vector3()
  const opposite = new THREE.Vector3(), midpoint = new THREE.Vector3()
  const rest = new THREE.Vector3(), target = rest.clone(), follow = rest.clone(), posture = rest.clone()
  const swayTo = rest.clone(), swayA = rest.clone(), swayB = rest.clone()
  let shiftAt = 0, phrase = 0, neck = 0, swayAt = .6
  let last = 0, nextBlink = 2.4, blinkAt = -4, nodAt = -4, voiced = 0, lastVoice = -4
  let focus = 0, glance = 0, thinkingAt, nodSize = 0
  let saccade = 0, saccadeTo = 0, saccadeY = 0, saccadeYTo = 0, saccadeAt = .5
  let smile = 0, surprise = 0, curious = 0, sympathy = 0
  let smileP = 0, sympathyP = 0, surpriseP = 0, curiousP = 0, attentionP = 0
  let smileScale = 1, sympathyScale = 1, surpriseScale = 1, curiousScale = 1
  let lastCaptionAt = -1, captionSeenAt = -4, captionVoiced = 0, captionBreak = false, captionQuestion = false
  let reactAt = -4, reactDuration = 1.2, reactSmilePeak = 0, reactBrowPeak = 0, reactTiltPeak = 0, reactSeq = 0
  let listenSmile = 0, listenBrow = 0, listenTilt = 0, listenGate = 1
  let jaw = 0, round = 0, mask = 0, attention = 0, emphasis = 0, move = 1
  const start = performance.now()
  return {
    update({speaking,listening,volume,vowel,spread=.5,voiced=1,userVoice,userCaption,pose:gpu,heldPose,mode='conversation',thinking,resumed,cue}) {
      const now = performance.now()
      if (gpu && gpu.length !== packetSize) gpu = null
      // A fixed 28 ms gate misses 25 fps at 72 Hz. Leave a tick of slack for a
      // fresh pose, and skip redundant draws unless the GPU stream stalls.
      const interval = gpu ? (heldPose ? 72 : 24) : (speaking ? 28 : 39)
      if (document.hidden || !canvas.clientHeight || now-last < interval) return
      const dt = Math.min(.1,(now-last)/1000), t = (now-start)/1000
      last = now
      move = reduced.matches ? 0 : damp(move,mode==='calm' ? .22 : 1,5,dt)
      const age = (now-cue?.at)/1000
      const expression = age>=0 && (age<1.2 || now<cue.until) ? cue.expression : 'neutral'
      // A single eye and cheek squeeze settles into a smile. Keep the jaw
      // free for speech even if the cue arrives well before the first word.
      const settleFace = age>1.2 ? 1-.4*smoothstep(age,1.2,1.6) : 1
      const strength = (mode==='calm' ? Math.min(move,.22) : move)*settleFace
      const amused = expression==='amused' && mode!=='calm'
        ? move*smoothstep(age,.06,.3)*(1-smoothstep(age,.42,.84)) : 0
      const smileOn = expression==='smile' || expression==='amused'
      if (smileOn) smileScale = expression==='smile' ? move*settleFace : strength
      smileP = ramp(smileP, smileOn ? 1 : 0, .28, expression==='sympathetic' ? .16 : .52, dt)
      const sympathyOn = expression==='sympathetic'
      if (sympathyOn) sympathyScale = strength
      sympathyP = ramp(sympathyP, sympathyOn ? 1 : 0, .32, .56, dt)
      const surpriseOn = expression==='surprised' && age<.72
      if (surpriseOn) surpriseScale = move
      surpriseP = ramp(surpriseP, surpriseOn ? 1 : 0, .18, .36, dt)
      const curiousOn = expression==='curious'
      if (curiousOn) curiousScale = move
      curiousP = ramp(curiousP, curiousOn ? 1 : 0, .30, .50, dt)
      if (reduced.matches) smileP = sympathyP = surpriseP = curiousP = 0
      smile = ease(smileP)*smileScale
      sympathy = ease(sympathyP)*sympathyScale
      surprise = ease(surpriseP)*surpriseScale
      curious = ease(curiousP)*curiousScale
      attentionP = ramp(attentionP, listening && !speaking ? 1 : 0, .48, .36, dt)
      attention = ease(attentionP)
      // Audio may already be scheduled when the cue starts. Keep the facial
      // reaction through speech, but let phonemes own the jaw and lip contour.
      const silent = !speaking && !gpu
      const reaction = (silent || mode!=='calm') && expression==='surprised'
        ? surprise*smoothstep(age,.06,.34)*(1-smoothstep(age,.48,.8)) : 0
      const gasp = silent ? reaction : 0
      // Without the GPU the mouth follows the meter, but a spread vowel barely
      // drops the jaw while an open one does, so the low band scales the opening.
      if (gpu) jaw = gpu[0]/255
      else {
        // A nasal /m/ is loud but dark with no low-harmonic gap: the quiet floor
        // only opens the jaw while the spectrum still has a bright vowel in it.
        // A sibilant is bright without voice, and must not open it either.
        const floor = .18*smoothstep(spread,.2,.5)*voiced
        // Loudness rides along, it does not dominate: at 2*volume a third of a
        // loud phrase pinned the jaw at 1, where /e/ and /a/ drew the same mouth.
        const openTo = speaking ? Math.min(1,(floor+.82*vowel)*(.6+.6*volume)) : gasp
        // Lips meet faster than they part, so a bilabial stop closes the mouth.
        // Opening at 26 moved the jaw .47 of its travel in one frame on fr-s;
        // 20 cuts that to .40 and stays under a frame of lag.
        jaw = damp(jaw,openTo,openTo < jaw ? 44 : 20,dt)
      }
      // Rounding is the other axis: a dark spectrum is a rounded /u/, a bright one
      // a spread /i/, and an open /a/ lands in between without either extreme.
      round = damp(round,speaking ? jaw*(.55-spread)*1.8 : 0,19,dt)
      if (uniforms.atlas.value!==portrait) ready = damp(ready,1,15,dt)
      uniforms.neutral.value = ready*(1-smile)*(1-gasp)
      // Invert kernel.js's Z displacement at the upper lip centre (unit
      // influence). Subtracting jaw motion avoids mistaking an open /a/ for /u/.
      const centre = points[13]
      const protrusion = gpu ? ((gpu[centre.offset+2]-128)/2-jaw*centre.dz)/22 : round*3.5
      // The pursed crop has no teeth, so it only covers a small, dark opening
      // where a rounded /u/ or /o/ would hide them anyway.
      const coverage = gpu ? smoothstep(protrusion,.04,.70)
        : (1-smoothstep(vowel,.25,.6))*(1-smoothstep(spread,.34,.5))
      // Without phonemes the crop swap lands mid-syllable, so fade it over ~200 ms.
      if (!gpu) mask = damp(mask, coverage, 11, dt)
      const rounded = uniforms.rounded.value = ready*(gpu ? coverage : mask)*smoothstep(jaw,.02,.12)
      const hearing = listening && !speaking && userVoice > .022*8
      if (!thinking || hearing || speaking || resumed) thinkingAt = undefined
      else thinkingAt ??= t
      const wait = thinkingAt===undefined ? 0 : t-thinkingAt
      const aside = thinkingAt!==undefined && wait < .85
      glance = damp(glance,aside ? 1 : 0,aside ? 9 : 15,dt)
      // Let a long listening turn soften after the initial nod. On a
      // confirmed wait, look back once, lean in and settle without a loop.
      const detail = mode==='calm' ? 0 : move
      const engaged = 1-.35*detail*smoothstep(voiced,1.9,3.4)
      const returning = detail*smoothstep(wait,.85,1.7)*(.9-.65*smoothstep(wait,2.6,5.8))
      focus = damp(focus,hearing ? engaged : resumed ? 1 : returning,hearing ? 7 : 4,dt)
      const elapsed = t-nextBlink, blinkTime = aside ? .26 : .19
      // Fast close, brief contact and a slower reopening.
      const regular = smoothstep(elapsed,0,blinkTime*.39) * (1-smoothstep(elapsed,blinkTime*.5,blinkTime))
      // A quarter of the gaze shifts come with their own blink, the way eyes
      // reset. It never moves the standing schedule, so the pacing holds.
      const swept = t-blinkAt
      const sweptBlink = swept>0 && swept<blinkTime
        ? smoothstep(swept,0,blinkTime*.39) * (1-smoothstep(swept,blinkTime*.5,blinkTime)) : 0
      const blink = uniforms.blink.value = reduced.matches ? 0 : Math.max(regular,sweptBlink)
      if (elapsed > blinkTime) nextBlink = t+2.6+wobble(nextBlink*1.7+5.3)*3.4
      // Listening backchannels: light nod within a long phrase, coordinated nod +
      // warm smile + eyebrow lift at mic/caption pause points, never while speaking.
      listenGate = damp(listenGate, speaking || !listening || reduced.matches ? 0 : 1, speaking ? 24 : 12, dt)
      if (!listening || speaking || reduced.matches) {
        voiced = 0; captionVoiced = 0; captionBreak = false; captionQuestion = false
        if (userCaption && typeof userCaption.at === 'number') lastCaptionAt = userCaption.at
      } else {
        if (t-lastVoice > 1) voiced = 0
        if (t-captionSeenAt > 1.5) { captionVoiced = 0; captionBreak = false; captionQuestion = false }
        if (userCaption && typeof userCaption.at === 'number' && userCaption.at !== lastCaptionAt &&
            now - userCaption.at >= 0 && now - userCaption.at < 800) {
          lastCaptionAt = userCaption.at
          captionSeenAt = t
          captionVoiced = Math.min(2, captionVoiced + .38)
          const txt = typeof userCaption.text === 'string' ? userCaption.text : ''
          if (captionPauseRe.test(txt)) captionBreak = true
          if (captionQuestionRe.test(txt)) captionQuestion = true
        }
        if (hearing) {
          voiced += dt
          lastVoice = t
        }
        const micPause = voiced>.45 && t-lastVoice>.25
        const capPause = !hearing && ((captionBreak && t-captionSeenAt>=.12) || (captionVoiced>=.35 && t-captionSeenAt>.32))
        const midPhrase = hearing && voiced>=1.6 && voiced-dt<1.6
        if ((micPause || capPause || midPhrase) && t-nodAt>1.8) {
          if (midPhrase) {
            nodSize = .044
            nodAt = t
          } else {
            reactSeq++
            nodSize = .054 + .024*wobble(reactSeq*7.1+.3)
            nodAt = t
            reactAt = t
            reactDuration = 1.05 + .35*wobble(reactSeq*13.7+1.1)
            reactSmilePeak = (captionQuestion ? .18 : .26) + .14*wobble(reactSeq*17.3+2.3)
            reactBrowPeak = (captionQuestion ? 5.2 : 2.6) + 1.6*wobble(reactSeq*23.1+.9)
            reactTiltPeak = captionQuestion ? .024 : .016*(wobble(reactSeq*29.3+.5)-.5)
            voiced = 0; captionVoiced = 0; captionBreak = false; captionQuestion = false
          }
        }
        if (t-lastVoice>.25) voiced = 0
      }
      const ra = t - reactAt
      const reactActive = !speaking && listening && !reduced.matches && expression==='neutral' && ra>=0 && ra<reactDuration
      const reactEnv = reactActive ? smoothstep(ra,0,.22)*(1-smoothstep(ra,reactDuration*.42,reactDuration)) : 0
      listenSmile = damp(listenSmile, reactEnv*reactSmilePeak*move, speaking ? 24 : 10, dt)
      listenBrow = damp(listenBrow, reactEnv*reactBrowPeak*move, speaking ? 24 : 10, dt)
      listenTilt = damp(listenTilt, reactEnv*reactTiltPeak*move, speaking ? 24 : 8, dt)
      if (reduced.matches) listenSmile = listenBrow = listenTilt = 0
      const totalSmile = Math.min(1, smile + listenSmile*(1-sympathy)*(1-surprise))
      const relaxed = silent ? move*attention*(1-totalSmile)*(1-gasp) : 0
      uniforms.jaw.value = jaw
      emphasis = damp(emphasis,speaking ? volume : 0,5,dt)
      const nod = expression==='nod' ? age : Math.max(0,t-nodAt)
      const nodGain = expression==='nod' ? .124 : nodSize*listenGate
      const pitch = nodGain*smoothstep(nod,0,.06)*sin(8*nod)*exp(-3.5*nod)
      const breathPhase = 1.46*t
      const breath = move*(sin(breathPhase)-.24*sin(2*breathPhase)+.18*sin(.63*t))
      // Small, frequent hashed head micro-sway so glasses and hair stay natural.
      if (t >= swayAt) {
        swayTo.set(
          (wobble(swayAt*1.3+2.1)-.5)*.022,
          (wobble(swayAt*1.7+4.9)-.5)*.012,
          (wobble(swayAt*2.3+8.3)-.5)*.026
        )
        swayAt += 1.3 + 1.2*wobble(swayAt*1.1+6.7)
      }
      const swaySettle = 1-exp(-4.2*dt)
      swayA.lerp(swayTo, swaySettle)
      swayB.lerp(swayA, swaySettle)
      // Each phrase can shift weight. Hold a pose through short gaps, then settle.
      if (t >= shiftAt && (hearing || (speaking && volume>.2))) {
        const energy = speaking ? 1 : .58
        target.set(energy*57*sin(2.35*t+.4),energy*45*sin(3.02*t+1),.073*sin(1.73*t+.25))
        shiftAt = t+(speaking ? 1.06 : 1.55)+.35*sin(t*.91)
      }
      const settle = 1-exp(-(speaking ? 7 : 5)*dt)
      follow.lerp(t-shiftAt>1 ? rest : target,settle)
      posture.lerp(follow,settle)
      const shift = move*posture.x
      const bodyRise = move*posture.y
      const headRise = move*(-44*pitch+18*emphasis)
      const intent = detail*attention*focus*(1-smile)*(1-surprise)
      const turn = detail*(.045*focus-.03*smile-.034*surprise)
      // Eyes are never still. Human conversational fixations land every ~0.5-1.4 s,
      // mostly small eye-contact shifts with occasional wider glances.
      if (t>=saccadeAt) {
        const wide = wobble(saccadeAt+5.1) > .55
        const span = (speaking ? .16 : .28)*(wide ? 1 : .62)
        const nextX = (wobble(saccadeAt)-.5)*span
        const nextY = (wobble(saccadeAt+7.1)-.48)*(speaking ? .04 : .08)
        // A wide shift away from the last one sometimes carries a blink.
        if (Math.abs(nextX-saccadeTo) > .04 && t-blinkAt > 1.4 && wobble(saccadeAt+1.7) < .4) blinkAt = t
        saccadeTo = nextX
        saccadeYTo = nextY
        saccadeAt += .48+.95*wobble(saccadeAt+3.7)
      }
      saccade = damp(saccade,saccadeTo,34,dt)
      saccadeY = damp(saccadeY,saccadeYTo,30,dt)
      angle.set(move*(.009*sin(t*.83)+.004*sin(t*1.47+.8)+swayB.x+.0035*breath+pitch+.012*emphasis+.015*glance+.02*saccadeY)-.018*surprise-.022*reaction+.012*sympathy-.018*amused,
        move*((1-.7*focus)*(.018*sin(t*.58)+.007*sin(1.21*t)+swayB.y)-.014*emphasis+.025*glance+.025*saccade)+turn,
        move*(.012*sin(.67*t)+.005*sin(1.13*t+1.2)+swayB.z-.012*attention+posture.z*(1-surprise-.4*sympathy))+listenTilt+.061*curious-.093*surprise-.047*reaction-.026*sympathy)
      rotation.setFromEuler(angle)
      const lean = move*(attention*18+focus*24-posture.y*1.45)+curious*34+surprise*40
      // Measure the accent against the slower phrase level. The neck leads
      // the torso a little and lets a deliberate nod take precedence.
      phrase = damp(phrase,speaking ? volume : 0,2,dt)
      const stress = Math.min(1,emphasis/(.25+phrase))
      neck = damp(neck,.0013*follow.x*stress,11,dt)
      // Keep the left nostril in view, accounting for camera parallax.
      const limit = Math.min(0,-.044-angle.y-shift/distance)
      const arc = Math.max(limit,detail*neck)*(1-smoothstep(pitch,0,.055))
      const twist = sin(arc), recede = Math.cos(arc)-1
      const gaze = (move*(glance*.06+saccade)-turn-.55*arc)*(1-blink)
      const gazeY = move*(glance*.045+saccadeY)*(1-blink)
      const squint = 2*totalSmile+detail*totalSmile+1.4*intent+2*amused
      const release = reaction-gasp+.5*intent-.55*detail*totalSmile-.32*amused+.45*sympathy
      // The open-mouth exposure has naturally raised corners.
      const relaxCorners = Math.max((7+5*intent)*relaxed,(12+4*jaw)*sympathy)
      const lift = move*(3.5*focus+4*emphasis+6*Math.max(0,volume-emphasis))+listenBrow+surprise*17
      const chinPt = points[152]
      const chinPacked = gpu && chinPt.offset
      const chinDropX = chinPacked ? (gpu[chinPt.offset]-128)/2 : jaw*chinPt.dx
      const chinDropY = (chinPacked ? (gpu[chinPt.offset+1]-128)/2 : -jaw*chinPt.dy) - gasp*chinPt.chin
      const chinDropZ = chinPacked ? (gpu[chinPt.offset+2]-128)/2 : jaw*chinPt.dz
      function pose(buffer,i,x,y,z,h) {
        // Clamp deep hair-halo vertices (z=-390 behind the hair/neck edge) near the
        // cervical plane so pitch/yaw never levers them opposite to the jaw/neck in front.
        const zRot = h>0 && h<.85 ? Math.max(z,-210) : z
        pt.set(x,y,zRot).sub(pivot)
        // Fade the extra rotation before the steep temple and ear contours while
        // keeping mid-neck twist uniform across left/center/right.
        const w = Math.max(smoothstep(z,-120,-45), h>.25 && h<.85 && y<-180 ? .45 : 0)
        const tx = pt.x, tz = pt.z
        pt.x += (tx*recede+tz*twist)*w
        pt.z += (tz*recede-tx*twist)*w
        pt.applyQuaternion(rotation).add(pivot)
        // Compensate for the studio camera offset at each depth. Keep the head
        // rigid above the jawline, keep the outer hair halo centered between hair
        // and backdrop, and keep neck/shoulders grounded without seesaw.
        const scale = 1-z/distance
        const {x:cx,y:cy} = camera.position
        const rim = 1-smoothstep(Math.max(Math.abs(x/scale-cx),Math.abs(y/scale-cy)),620,780)
        const shoulders = smoothstep(-y/scale,125,575)
        const torso = rim*scale*(1-.86*shoulders)
        const neckZone = h>0 && h<.85 && -y/scale>210
        const carry = rim*scale*(h>.9 ? 1 : neckZone ? Math.min(1-.86*shoulders, .31+.64*h) : 1-.86*shoulders)
        // Smooth vertical fade of roll follow: ~42% on the upper hair halo (keeps
        // halo centered between hair and studio wall), fading to ~10% on neck/shoulders.
        const haloFade = 1-smoothstep(-y/scale,160,300)
        const rollFollow = (.10 + .34*haloFade)*torso*(1-h)
        buffer.setXYZ(i,
          x+cx*(1-scale)+h*(pt.x-x)+carry*shift-rollFollow*angle.z*(y/scale-pivot.y),
          y+cy*(1-scale)+h*(pt.y-y)+carry*bodyRise+rim*scale*h*headRise+rollFollow*angle.z*(x/scale-pivot.x)+torso*(breath*(2.6+7.2*shoulders)+8*shoulders*intent),
          z+h*(pt.z-zRot)+carry*lean+torso*breath*(1.6+2*shoulders))
      }
      for (let i=0;i<points.length;i++) {
        const {x,y,z,h,neckJaw,dx,dy,dz,lip,offset:k,eye,lid,open,travel,brow,corner,cheek,upperCheek,chin,cx} = points[i]
        const grin = totalSmile*corner
        if (eye || travel) {
          const drop = travel*blink
          pose(position,i,x+eye*gaze*(z+52),y+eye*gazeY*(z+52)+(6*open*surprise-lid*squint)*(1-blink)-drop,
            z-eye*gaze*(x-cx)+drop*.45*(1-blink),h)
        }
        else if (brow) {
          const innerBrow = 1-smoothstep(Math.abs(x+30),55,145)
          pose(position,i,x,y+brow*(lift+(x<0 ? 12 : 4)*curious+12*innerBrow*sympathy),z,h)
        }
        else {
          const packed = gpu && k
          const ax = (packed ? (gpu[k]-128)/2 : jaw*dx-.57*round*lip*x) + neckJaw*chinDropX
          const ay = (packed ? (gpu[k+1]-128)/2 : -jaw*dy) + neckJaw*chinDropY
          const az = (packed ? (gpu[k+2]-128)/2 : jaw*dz+28*round*lip) + neckJaw*chinDropZ
          // Purse toward the centre, rolling the upper lip over the incisors.
          const purse = gasp*(.44*lip+.09*corner)
          const loosen = gasp*cheek+release*upperCheek
          const drop = relaxCorners*corner+gasp*(11*corner+lip*(15-.25*Math.max(0,dy))+chin)+9*loosen
          pose(position,i,x+ax+Math.sign(x)*(6*grin-5*loosen)-(x+6)*purse,
            y+ay+14*grin-drop,z+az-4*grin+28*purse,h)
        }
      }
      // Pull the side pairs inward on a curve, keeping the outer pairs in
      // contact and the centre open as the jaw lowers.
      midpoint.fromBufferAttribute(position,13).lerp(pt.fromBufferAttribute(position,14),.5)
      for (let j=0;j<rim.length;j++) {
        const i = rim[j], section = Math.abs(4-Math.floor(j/2))
        const inset = section===3 ? .36 : section===2 ? .22 : 0
        opposite.fromBufferAttribute(position,rim[j^1])
        pt.fromBufferAttribute(position,i).lerp(opposite,rounded*(section>=3 ? .5 : .06))
          .lerp(midpoint,rounded*inset)
        position.setXYZ(points.length+j,pt.x,pt.y,pt.z)
      }
      // Round each corner inside its original triangle. The two points on
      // the lip edge share UVs, so the new sample stays at the UV midpoint.
      for (const [a,,end,k] of corners) {
        pt.fromBufferAttribute(position,end-2).lerp(opposite.fromBufferAttribute(position,a),.25)
          .lerp(opposite.fromBufferAttribute(position,end),.5)
        position.setXYZ(k,pt.x,pt.y,pt.z)
      }
      position.needsUpdate = true
      mouth.visible = jaw>.002
      if (mouth.visible) {
        // A barely open jaw shows the incisors as a bright band through the seam,
        // so bring the cavity in only once the lips have really parted.
        const fade = smoothstep(jaw,.05,.16)
        const visible = (1-rounded)**2*fade
        for (let i=0;i<inner.count;i++) {
          const x = (i%17-8)*12, row = Math.floor(i/17)
          const z = -9-.006*x*x-(row>3 ? 22 : 0)
          // Rounded lips shade the recess, leaving light on the tongue tip.
          const light = 1-gasp*(.62+.23*smoothstep(-z,12,50)-.38*smoothstep(row,4,7))
          shade.setXY(i,light*visible,light*(1-visible)*(.22+.28*smoothstep(row,1,6))*fade)
          // Extend the backing behind raised corners without moving the teeth.
          const y = 775-.08*x-jaw*11+(row-1)*10-Math.max(0,row-3)*(1-jaw)*4-(row===0 ? 22 : 0)
          pose(inner,i,(x-6)*(1-z/distance),(height/2-y)*(1-z/distance),z,1)
        }
        inner.needsUpdate = true
        shade.needsUpdate = true
      }
      shoulderMotion.fromBufferAttribute(position,shoulderIndex).sub(shoulderRest)
      hand.update({cue,now,move,mode,shoulderMotion,emphasis})
      renderer.render(scene,camera)
      return !!gpu
    },
    dispose() {
      disposed = true
      if (uniforms.atlas.value!==portrait) uniforms.atlas.value.dispose()
      resize.disconnect()
      hand.dispose()
      for (const item of [uniforms.portrait.value,uniforms.expression.value,skin,shape,cavity,mouth.material,renderer]) item.dispose()
    }
  }
}
