import * as THREE from 'three'
import { vertices, indices } from './camille.json'

// The two exposures of the original character are already lit. Calibrate both
// to the portrait camera, including the window and shelves behind the head.
const width = 1122, height = 1402, distance = 2250
const { sin, exp, PI } = Math
const { damp } = THREE.MathUtils
const vertexShader = `
  attribute vec2 articulation;
  attribute float depth;
  varying float referenceW;
  varying vec2 resting, talking;
  void main() {
    referenceW = depth;
    resting = uv*depth;
    talking = articulation*depth;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.);
  }
`
const fragmentShader = `
  uniform sampler2D portrait, expression;
  uniform float blink, jaw;
  varying vec2 resting, talking;
  varying float referenceW;
  float lid(vec2 eye) {
    vec2 p = (resting/referenceW - eye) / vec2(73., 40.);
    p.y += .16 * p.x;
    float mask = 1. - smoothstep(.81, 1.16, length(p));
    return mask * (1. - smoothstep(blink * 2.85 - 1.45, blink * 2.85 - .88, p.y));
  }
  void main() {
    float eyes = lid(vec2(416.,544.)) + lid(vec2(644.,533.));
    float lips = 1. - smoothstep(.82, 1.2, length((resting/referenceW - vec2(555.,780.)) / vec2(135.,61.)));
    vec2 size = vec2(1122.,1402.)*referenceW;
    vec4 skin = texture2D(portrait, resting / size);
    vec4 detail = texture2D(expression, talking / size);
    gl_FragColor = mix(skin, detail, max(eyes, lips * smoothstep(.04,.42,jaw)));
    #include <colorspace_fragment>
  }
`

export async function createCamille(canvas) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const loader = new THREE.TextureLoader()
  const [portrait, expression] = await Promise.all(['camille','expression'].map(name => loader.loadAsync('./' + name + '.webp')))
  for (const map of [portrait, expression]) {
    map.flipY = false
    map.colorSpace = THREE.SRGBColorSpace
  }
  const renderer = new THREE.WebGLRenderer({canvas, antialias:true})
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2))
  const camera = new THREE.PerspectiveCamera(30, 1, 100, 7000)
  const scene = new THREE.Scene()
  const uniforms = {portrait:{value:portrait}, expression:{value:expression}, blink:{value:0}, jaw:{value:0}}
  const skin = new THREE.ShaderMaterial({uniforms, vertexShader, fragmentShader, side:THREE.DoubleSide})
  const shape = new THREE.BufferGeometry()
  const uv = [], articulation = [], points = []
  let packetSize = 1
  // MediaPipe 3D landmarks + fitted hair, shoulders and room. Per vertex:
  // x, y, depth, head influence in percent, three offsets for jaw opening.
  for (let i = 0; i < vertices.length; i += 7) {
    const [x,y,z,h,dx,dy,dz] = vertices.slice(i,i+7)
    const scale = 1 - z / distance
    const lip = Math.max(0, 1 - ((x-555)/135)**2 - ((y-779)/62)**2)
    const offset = i < 468*7 && y >= 700 ? packetSize : 0
    if (offset) packetSize += 3
    points.push({x:(x-width/2)*scale, y:(height/2-y)*scale, z, h:h/100, dx, dy, dz, lip, offset})
    uv.push(x,y)
    articulation.push(x+dx,y+dy)
  }
  const position = new THREE.Float32BufferAttribute(new Float32Array(points.length * 3), 3)
  position.setUsage(THREE.DynamicDrawUsage)
  shape.setAttribute('position',position)
  shape.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2))
  shape.setAttribute('depth',new THREE.Float32BufferAttribute(points.map(p => 1-p.z/distance),1))
  shape.setAttribute('articulation',new THREE.Float32BufferAttribute(articulation,2))
  shape.setIndex(indices)
  scene.add(new THREE.Mesh(shape,skin))

  // A recessed curved dental arch. Upper teeth stay anchored while the tongue
  // follows the mandible. The lip aperture in the head mesh provides occlusion.
  const cavity = new THREE.PlaneGeometry(1,1,16,8)
  const inner = cavity.attributes.position
  const mouth = new THREE.Mesh(cavity, new THREE.MeshBasicMaterial({map:expression,side:THREE.DoubleSide}))
  for (let i=0; i<inner.count; i++) {
    const col = i%17, row = Math.floor(i/17)
    const x = (col-8)*12
    const y = 764 - .08*x + .00065*x*x + Math.max(0,row-1)*8
    cavity.attributes.uv.setXY(i,(554+x)/width,y/height)
  }
  scene.add(mouth)
  const resize = new ResizeObserver(() => {
    if (!canvas.clientHeight) return
    camera.aspect = canvas.clientWidth / canvas.clientHeight
    const view = Math.min(height-35, (width-40)/camera.aspect)
    camera.fov = 360/PI * Math.atan(view/(2*distance))
    camera.updateProjectionMatrix()
    renderer.setSize(canvas.clientWidth,canvas.clientHeight,false)
  })
  resize.observe(canvas)
  const angle = new THREE.Euler(), rotation = new THREE.Quaternion()
  const pivot = new THREE.Vector3(-24,84,-165), pt = new THREE.Vector3()
  let last = 0, nextBlink = 2.4, nodAt = -4, voiced = 0, lastVoice = 0
  let jaw = 0, round = 0, attention = 0, emphasis = 0, move = 1
  const start = performance.now()
  return {
    update({speaking,listening,volume,vowel,userVoice,pose:gpu,mode='conversation'}) {
      const now = performance.now()
      if (document.hidden || !canvas.clientHeight || now-last < (speaking ? 28 : 39)) return
      const dt = Math.min(.1,(now-last)/1000), t = (now-start)/1000
      last = now
      attention = damp(attention,listening && !speaking ? 1 : 0,3,dt)
      if (gpu && gpu.length !== packetSize) gpu = null
      jaw = gpu ? gpu[0]/255 : damp(jaw,speaking ? Math.min(1,volume*1.27) : 0,26,dt)
      round = damp(round,jaw*(.55-vowel),19,dt)
      const elapsed = t-nextBlink
      uniforms.blink.value = elapsed < 0 || reduced.matches ? 0 : sin(PI*Math.min(1,elapsed/.19))**.72
      if (elapsed > .2) nextBlink = t+2.7+Math.random()*3.7
      // Acknowledge a phrase once, after a pause. userVoice is microphone RMS × 8.
      if (!listening || speaking || reduced.matches) voiced = 0
      else if (userVoice>.022*8) {
        voiced += dt
        lastVoice = t
      } else if (voiced && t-lastVoice>.25) {
        if (voiced>.45 && t-nodAt>2) nodAt = t
        voiced = 0
      }
      uniforms.jaw.value = jaw
      move = reduced.matches ? 0 : damp(move,mode==='calm' ? .22 : 1,5,dt)
      emphasis = damp(emphasis,speaking ? volume : 0,5,dt)
      const nod = Math.max(0,t-nodAt)
      const breath = move*(sin(1.39*t)+.32*sin(2.27*t))
      angle.set(move*(.012*sin(t*.83)+.078*sin(8*nod)*exp(-3.5*nod)+.012*emphasis),
        move*(.024*sin(t*.58)+.009*sin(1.21*t)-.014*emphasis),move*(.016*sin(.67*t)-.023*attention))
      rotation.setFromEuler(angle)
      const lean = move*attention*12
      function pose(buffer,i,x,y,z,h) {
        pt.set(x,y,z).sub(pivot).applyQuaternion(rotation).add(pivot)
        const shoulders = z > -200 ? Math.max(0,-y/180) : 0
        buffer.setXYZ(i,x+h*(pt.x-x),y+h*(pt.y-y)+breath*h*1.7+(breath+move*emphasis)*shoulders,z+h*(pt.z-z+lean))
      }
      for (let i=0;i<points.length;i++) {
        const {x,y,z,h,dx,dy,dz,lip,offset:k} = points[i]
        if (gpu && k) pose(position,i,x+(gpu[k]-128)/2,y+(gpu[k+1]-128)/2,z+(gpu[k+2]-128)/2,h)
        else pose(position,i,x+jaw*dx-.57*round*lip*x,y-jaw*dy,z+jaw*dz+28*round*lip,h)
      }
      position.needsUpdate = true
      mouth.visible = jaw>.002
      if (mouth.visible) {
        for (let i=0;i<inner.count;i++) {
          const x = (i%17-8)*12, row = Math.floor(i/17)
          const z = -9-.006*x*x-(row>3 ? 22 : 0)
          const y = 775-.08*x-jaw*11+(row-1)*10-Math.max(0,row-3)*(1-jaw)*4
          pose(inner,i,(x-6)*(1-z/distance),(height/2-y)*(1-z/distance),z,1)
        }
        inner.needsUpdate = true
      }
      const offset = Math.max(0, height/2-541/camera.aspect-12)
      camera.position.set(move*3*sin(.43*t),Math.min(126,offset),distance)
      renderer.render(scene,camera)
    },
    dispose() {
      resize.disconnect()
      for (const item of [portrait,expression,skin,shape,cavity,mouth.material,renderer]) item.dispose()
    }
  }
}
