import * as THREE from 'three'

const {cos, sin, PI} = Math
const {smoothstep} = THREE.MathUtils
const sides = 24
// Right hand, palm towards camera. Dimensions in mm from the wrist crease.
// MCP x, y, finger length, base radius, natural spread (index to little finger).
const digits = [[27,84,74,9,.14], [8,87,82,9.3,.02], [-11,83,76,8.8,-.105], [-28,75,61,7.6,-.28]]
const arm = [
  [-220,40,33],[-105,34,28],[-40,26,21],[-12,24,18],[-4,24,17],[0,24,16.5],
  [3,24,17],[11,26,17],[24,29,17],[35,32,16],[48,35,15],[60,37,14],
  [72,37,13],[80,37,12],[86,34,10],[91,25,7],[94,14,4],[95,.1,.1]
]
// Distance along the finger, radius and shading at the palmar folds.
const profile = [[-.1,.92], [0,1.04], [.08,1], [.16,.94], [.32,.9], [.41,.92],
  [.47,.945], [.49,.91,.72], [.51,.93], [.58,.84], [.68,.8], [.735,.81],
  [.76,.78,.76], [.79,.8], [.83,.79], [.88,.78], [.93,.74], [.96,.65], [.99,.39], [1,.04]]
const counts = {one:1, two:2, three:3, open_palm:4, wave:4, thumbs_up:0}
const skin = new THREE.Color(0xd99b7e), nail = new THREE.Color(0xe5a091)

// Match the diffused window and warm edge light baked into the studio portrait.
const vertexShader = `
  varying vec3 n, tint, local;
  void main() {
    // Blend the base of each digit into the arched palm where the surfaces meet.
    float join = (1.-smoothstep(6.,16.,abs(position.y-83.)))
      *(1.-smoothstep(10.,22.,position.z))*smoothstep(0.,6.,position.z);
    vec3 arch = normalize(vec3(.014*position.x,.1,1.));
    n = normalMatrix*mix(normal,arch,.72*join);
    tint = color;
    local = position;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
  }
`
const fragmentShader = `
  varying vec3 n, tint, local;
  float crease(float d) { return 1.-smoothstep(0.,1.1,abs(d)); }
  void main() {
    vec3 N = normalize(n);
    float light = max(0.,dot(N,normalize(vec3(-.55,.63,1.))));
    float rim = max(0.,dot(N,normalize(vec3(1.,.4,-.45))));
    float sheen = max(0.,dot(N,normalize(vec3(-.24,.28,1.))));
    vec3 shade = vec3(.32,.26,.24)+.79*light+vec3(1.,.82,.6)*rim*rim;
    float x=local.x, y=local.y;
    float palm = smoothstep(.15,.85,N.z)*(1.-smoothstep(13.,19.,local.z));
    float folds = crease(y-71.+.004*x*x+.08*x)*(1.-smoothstep(-8.,22.,x))
      + crease(y-54.-.28*x)*(1.-smoothstep(19.,29.,abs(x)))
      + crease(x-3.-.016*(y-36.)*(y-36.))*smoothstep(10.,32.,y)*(1.-smoothstep(52.,66.,y));
    float grain = fract(sin(dot(floor(local.xy*1.5),vec2(12.99,78.23)))*43758.55);
    gl_FragColor = vec4(tint*shade*(.96+.08*grain-.21*folds*palm)+.023*pow(sheen,28.),1.);
    #include <colorspace_fragment>
  }
`

// A single lofted surface per digit bends through the knuckles. Palm and
// forearm share their rings so the wrist stays continuous while waving.
function geometry() {
  const mesh = new THREE.BufferGeometry()
  const count = (arm.length + profile.length * 5) * sides
  const position = new THREE.Float32BufferAttribute(new Float32Array(count * 3), 3)
  const color = position.clone()
  mesh.setAttribute('position', position)
  mesh.setAttribute('color', color)
  const indices = []
  let base = 0
  for (const rows of [arm,profile,profile,profile,profile,profile]) {
    for (let i=0; i<(rows.length-1)*sides; i++) {
      const a = base+i, b = (i+1)%sides ? a+1 : a+1-sides
      indices.push(a,a+sides,b, b,a+sides,b+sides)
    }
    base += rows.length*sides
  }
  mesh.setIndex(indices)
  const p = new THREE.Vector3(), u = p.clone(), v = p.clone()
  function pose(gesture, open) {
    let index = 0
    function ring(rx, rz, shade, nailAt = 0, back = -1) {
      for (let j=0; j<sides; j++) {
        const a = j*2*PI/sides, x = cos(a), z = sin(a)
        const plate = nailAt > .79 && z*back > .6 && (x/.72)**2 + ((nailAt-.9)/.098)**2 < 1
        const tint = plate ? nail : skin
        const light = plate ? (nailAt>.95 ? 1.25 : 1.03) : 1-(1-shade)*Math.max(0,z)
        const dx = x*rx
        // The fleshy heel of the thumb and the little-finger pad flank a shallow hollow.
        const pad = index < arm.length*sides && z>0
          ? smoothstep(p.y,0,26)*(1-smoothstep(p.y,42,74))*(11*x*x+2*x-2) : 0
        const dz = z*(rz+pad+(plate ? .3 : 0))
        position.setXYZ(index, p.x+u.x*dx+v.x*dz, p.y+u.y*dx+v.y*dz, p.z+u.z*dx+v.z*dz)
        color.setXYZ(index++, tint.r*light, tint.g*light, tint.b*light)
      }
    }
    u.set(1,0,0)
    v.set(0,0,1)
    for (const [y,rx,rz] of arm) {
      p.set(Math.min(0,y)*.16, y, Math.min(0,y)*.07)
      const shadow = counts[gesture]<4 ? .22*smoothstep(y,22,56)*(1-smoothstep(y,60,87)) : 0
      ring(rx,rz,y===0 ? .8 : 1-shadow)
    }
    digits.forEach(([x,y,length,radius,spread], i) => {
      const raised = i < counts[gesture]
      const spreadAngle = raised ? (gesture==='two' ? [.22,-.15][i] : spread)*open : .04*(i-1)
      const bend = raised ? .44*(1-open)+.035+i*.015 : 1
      const c = cos(spreadAngle), s = sin(spreadAngle)
      u.set(c,-s,0)
      p.set(x,y-length*.1,raised ? 0 : -2)
      let prev = -.1, angle = 0
      for (const [f,r,shade=1] of profile) {
        const next = bend*(1.44*smoothstep(f,-.1,.13) + 1.65*smoothstep(f,.33,.62) + 1.13*smoothstep(f,.64,.88))
        const mid = (angle+next)/2, step = (f-prev)*length
        p.x += step*s*cos(mid)
        p.y += step*c*cos(mid)
        p.z += step*sin(mid)
        v.set(-s*sin(next),-c*sin(next),cos(next))
        ring(radius*r,radius*r*.94,shade,f)
        prev = f
        angle = next
      }
    })
    // Oppose the thumb across the curled fingers, or extend it radially.
    const thumb = gesture==='thumbs_up' ? [[14,22,-3],[27,48,7],[39,77,20],[43,105,22],[46,134,19]]
      : counts[gesture]===4 ? [[12,20,-3],[24,37,5],[31+9*open,51,11],[41+16*open,65,15],[45+23*open,83,16]]
      : [[12,20,-4],[27,34,8],[34,45,29],[21,52,53],[-11,58,58]]
    const path = new THREE.CatmullRomCurve3(thumb.map(pt => new THREE.Vector3(...pt)))
    for (const [f,r,shade=1] of profile) {
      const t = (f+.1)/1.1
      path.getPoint(t,p)
      const axis = path.getTangent(t)
      u.set(axis.y,-axis.x,0).normalize()
      v.crossVectors(u,axis)
      const radius = r*(10.4+6*Math.max(0,1-t*2))
      ring(radius,radius,shade,counts[gesture]===4 ? 0 : f,1)
    }
    position.needsUpdate = color.needsUpdate = true
    mesh.computeVertexNormals()
  }
  return {mesh, pose}
}

export function createHand(scene) {
  let hand, surface, last, amount
  return {
    update({cue,now,move,mode}) {
      const gesture = cue?.gesture
      const t = (now-cue?.at)/1000
      const duration = mode==='calm' ? 4 : 3.2
      if (!Object.hasOwn(counts,gesture) || !(t>=0 && t<duration)) {
        if (hand) hand.visible = false
        return
      }
      if (!hand) {
        surface = geometry()
        hand = new THREE.Mesh(surface.mesh,new THREE.ShaderMaterial({vertexColors:true,vertexShader,fragmentShader}))
        hand.scale.setScalar(3)
        hand.frustumCulled = false
        scene.add(hand)
      }
      hand.visible = true
      const rise = move ? smoothstep(t,0,.53)*smoothstep(duration-t,0,.55) : 1
      const open = move ? smoothstep(t,.18,.68)*smoothstep(duration-t,0,.43) : 1
      if (last!==gesture || amount!==open) surface.pose(gesture,open)
      last = gesture
      amount = open
      const up = gesture==='thumbs_up'
      const wave = gesture==='wave' ? .18*sin(7*t)*move*open : 0
      hand.rotation.set(-.055,up ? -.32 : -.07+.04*move*sin(3*t), (up ? .12 : .055)+wave)
      hand.position.set(-398+(up ? 60 : 0)-95*(1-rise),-1300+rise*(up ? 960 : 888)+move*6*sin(4*t),174)
    },
    dispose() {
      if (!hand) return
      scene.remove(hand)
      hand.geometry.dispose()
      hand.material.dispose()
    }
  }
}
