import * as THREE from 'three'

const {cos, sin, PI} = Math
const {smoothstep} = THREE.MathUtils
const sides = 24
// Right hand, palm towards camera. Dimensions in mm from the wrist crease.
// MCP x, y, length, radius, spread; curled joint flexion (MCP, PIP, DIP),
// inward yaw and depth of the arched knuckles, index through little finger.
const digits = [
  [27,84,74,9,.14,1.27,1.76,.96,-.12,-4],
  [8,87,82,9.3,.02,1.39,1.7,1.07,-.035,-2],
  [-11,83,76,8.8,-.105,1.48,1.64,1.16,.066,0],
  [-28,75,61,7.6,-.28,1.57,1.59,1.2,.185,4]
]
const arm = [
  [-285,45,36],[-105,36,29],[-40,27,21],[-12,24,18],[-4,24,17],[0,24,16.5],
  [3,24,17],[11,26,17],[24,29,17],[35,32,16],[48,35,15],[60,37,14],
  [72,37,13]
]
// Terminal palm ring follows the descending knuckle line. Its front and
// back share the same x/y profile, with three finger webs between them.
const knuckles = [[36,73,0],[34,72,6],[27,71,10],[21,72,11],[17.5,73,11],
  [8,74,13],[-1.5,72,12],[-11,70,12],[-19.5,67,11],[-23,66,10],
  [-28,64,9],[-33,63,5],[-35,63,0]]
// Distance along the finger, radius and shading at the palmar folds.
const profile = [[-.1,.9], [0,1.08], [.08,1.1], [.16,1.005], [.32,.91], [.41,.97],
  [.47,.985], [.49,.93,.77], [.51,.96], [.58,.84], [.68,.77], [.735,.82],
  [.76,.775,.82], [.79,.79], [.83,.76], [.88,.75], [.93,.705], [.96,.6], [.99,.32], [1,.095]]
const counts = {one:1, two:2, three:3, open_palm:4, wave:4, thumbs_up:0}
const skin = new THREE.Color(0xcc9071), nail = new THREE.Color(0xc68778)

// Match the diffused window and warm edge light baked into the studio portrait.
const vertexShader = `
  attribute vec4 pad;
  attribute vec3 rest;
  varying vec3 n, tint, local;
  varying vec4 finger;
  varying vec2 handUV;
  void main() {
    n = normalMatrix*normal;
    tint = color;
    local = rest;
    finger = pad;
    handUV = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.);
  }
`
const fragmentShader = `
  uniform sampler2D handMap;
  uniform float detail;
  varying vec3 n, tint, local;
  varying vec4 finger;
  varying vec2 handUV;
  float crease(float d) { return .7*(1.-smoothstep(.1,.97,abs(d)))+.3*exp2(-.18*d*d); }
  float patchLight(vec2 p) { return exp2(-dot(p,p)); }
  void main() {
    vec3 N = normalize(n);
    float light = max(0.,dot(N,normalize(vec3(-.53,.83,1.))));
    float rim = max(0.,dot(N,normalize(vec3(1.,.35,-.32))));
    float sheen = max(0.,dot(N,normalize(vec3(-.36,.32,1.))));
    vec3 shade = vec3(.25,.184,.175)+.89*light+vec3(1.5,1.2,.94)*pow(rim,4.);
    float x=local.x, y=local.y;
    float pads = 0., folds = 0.;
    float root = 1.-smoothstep(-.9,.12,finger.y);
    if (root>0.) {
      // Broader shadows below the knuckle pads, and tapered lines along the hollow.
      pads = patchLight((local.xy-vec2(15.,29.))/vec2(12.,21.))
        + patchLight((local.xy-vec2(-22.,45.))/vec2(12.,27.))
        + patchLight((local.xy-vec2(0.,78.))/vec2(32.,9.));
      float hollow = patchLight((local.xy-vec2(-4.,54.))/vec2(19.,21.));
      shade *= 1.+root*(-.36*hollow + .11*pads);
      float arc = y-69.+.006*x*x-.10*x+.46*sin(.42*x);
      float life = x-1.-.02*(y-34.)*(y-34.)+.35*cos(.57*y);
      folds = (crease(arc)+.46*crease(arc+.12*x))*patchLight(vec2((x+13.)/17.,0.))
        + crease(y-54.-.25*x-.004*x*x+.53*sin(.29*x))*patchLight(vec2(x/20.,0.))
        + (crease(life)+.33*crease(life-.21*(y-42.)))*patchLight(vec2((y-38.)/17.,0.))
        + .65*crease(y-3.-.006*x*x)*patchLight(vec2(x/16.,0.));
      float wrist = smoothstep(0.,36.,-y);
      shade *= 1.-vec3(.17,.14,.21)*wrist;
    }
    if (root<1.) {
      // Work in finger coordinates so the creases stay on the joint as it curls.
      float d = 78.*finger.y + .85*finger.x*finger.x;
      // Soft occlusion between the proximal pads, fading before the first joint.
      float web = (1.-smoothstep(.09,.31,finger.y))*(1.-root)*finger.x*finger.x;
      shade *= 1.-.15*web;
      float joint = crease(d-59.6);
      if (finger.w<.5) joint += crease(d-38.6)+.55*crease(d-36.);
      joint *= 1.-finger.x*finger.x;
      folds = mix(joint,folds,root);
      pads = mix(smoothstep(.65,.89,finger.y)+.52*(1.-finger.w)*crease((d-37.)*.17),pads,root);
    }
    float grain = fract(sin(dot(floor(local*1.5),vec3(12.99,78.23,39.42)))*43758.55);
    vec2 plate = vec2(finger.x/.72,(finger.y-.9)/.098);
    float nail = (1.-smoothstep(.78,1.12,dot(plate,plate)))*smoothstep(.55,.8,-finger.z);
    vec3 albedo = tint*(1.+vec3(.045,-.134,-.09)*pads);
    albedo *= 1.+nail*(vec3(.055,.09,.12)+.29*smoothstep(.936,.961,finger.y));
    float lines = folds*smoothstep(.12,.87,finger.z);
    if (detail>0.) {
      // Palm on the left, mirrored back on the right. Fade to the procedural
      // skin at the silhouette and reject gray gutters on lower mip levels.
      bool back = finger.z<0.;
      vec2 st = vec2(back ? 1.-handUV.x : handUV.x,handUV.y);
      vec3 sampleRGB = texture2D(handMap,st).rgb;
      float coverage = smoothstep(.34,.74,abs(finger.z))*smoothstep(.12,.32,sampleRGB.r-sampleRGB.b);
      float weight = detail*coverage*(1.-smoothstep(.95,.995,finger.y));
      // Linear means of the two panels and forearm. Keep measured local
      // variation, limiting highlights so the moving studio light still leads.
      vec3 mean = back ? vec3(.617,.262,.156) : vec3(.665,.275,.181);
      mean = mix(mean,vec3(.624,.278,.167),smoothstep(0.,28.,-y));
      vec3 modulation = clamp(sampleRGB/mean,.54,1.42);
      albedo = mix(albedo,tint*modulation,weight);
      lines *= 1.-weight;
      grain = mix(grain,.5,.7*weight);
    }
    float specular = (.006+.006*grain+.023*nail)*pow(sheen,13.+8.*grain+22.*nail);
    gl_FragColor = vec4(albedo*shade*(.951+.098*grain-.16*lines)+specular,1.);
    #include <colorspace_fragment>
  }
`

// One skin. Each digit starts on a shared loop of the palm so its normals,
// shading and motion continue across the joint without an intersecting cap.
function geometry() {
  const mesh = new THREE.BufferGeometry()
  const indices = []
  let count = 0
  // Cut an 8 by 4 window into the radial side of the palm for the thumb.
  const palm = arm.map((_,i) => Array.from({length:sides}, (_,j) =>
    i>7 && i<11 && (j<6 || j===23) ? -1 : count++))
  for (let i=0; i<palm.length-1; i++) for (let j=0; j<sides; j++) {
    if (i>=7 && i<11 && (j<6 || j>=22)) continue
    const k = (j+1)%sides
    indices.push(palm[i][j],palm[i+1][j],palm[i][k], palm[i][k],palm[i+1][j],palm[i+1][k])
  }
  for (let j=1; j<sides-1; j++) indices.push(0,j,j+1)
  const thumbRoot = [
    ...palm[7].slice(1,7), palm[8][6],palm[9][6],palm[10][6],
    ...palm[11].slice(0,7).reverse(), palm[11][23],palm[11][22],
    palm[10][22],palm[9][22],palm[8][22],palm[7][22],palm[7][23],palm[7][0]
  ]
  const edge = palm.at(-1)
  const webs = [4,6,8].map(j => [edge[j],count++,count++,count++,edge[sides-j]])
  const [a,b,c] = webs
  const roots = [
    [...edge.slice(0,4),...a,...edge.slice(21)],
    [a[2],a[1],a[0],edge[5],...b,edge[19],a[4],a[3]],
    [b[2],b[1],b[0],edge[7],...c,edge[17],b[4],b[3]],
    [c[2],c[1],c[0],...edge.slice(9,16),c[4],c[3]],
    thumbRoot
  ]
  // Two intermediate rings spread the junction across the knuckles.
  const bases = roots.map((root,digit) => {
    const base = count
    count += (profile.length-(digit===4 ? 6 : 3)+2)*sides
    const stride = sides/root.length
    for (let j=0; j<sides; j++) {
      const i = Math.floor(j/stride), next = base+(j+1)%sides
      indices.push(root[i],base+j,next)
      if ((j+1)%stride===0) indices.push(root[i],next,root[(i+1)%root.length])
    }
    const end = count-sides
    for (let i=base; i<end; i++) {
      const next = (i+1-base)%sides ? i+1 : i+1-sides
      indices.push(i,i+sides,next, next,i+sides,next+sides)
    }
    for (let j=1; j<sides-1; j++) indices.push(end,end+j+1,end+j)
    return base
  })
  mesh.setIndex(indices)
  // Only the shared boundary and its two transition rings need smoothing.
  // Each directed edge visits exactly one neighbour in this closed mesh.
  const weld = new Map()
  for (const [d,root] of roots.entries()) {
    for (const i of root) weld.set(i,[])
    for (let i=bases[d]; i<bases[d]+2*sides; i++) weld.set(i,[])
  }
  for (let i=0; i<indices.length; i++) {
    weld.get(indices[i])?.push(indices[i%3===2 ? i-2 : i+1])
  }
  const smooth = new Float32Array(weld.size*3)
  const position = new THREE.Float32BufferAttribute(new Float32Array(count * 3), 3)
  const color = position.clone(), pad = new THREE.Float32BufferAttribute(new Float32Array(count*4),4)
  mesh.setAttribute('position', position)
  mesh.setAttribute('color', color)
  mesh.setAttribute('pad', pad)
  const uv = new THREE.Float32BufferAttribute(new Float32Array(count*2),2)
  mesh.setAttribute('uv',uv)
  let mappedRoll
  const p = new THREE.Vector3(), u = p.clone(), v = p.clone()
  const joints = Array.from({length:14}, () => new THREE.Vector4())
  function pose(gesture, open, wave) {
    const up = gesture==='thumbs_up'
    const thumbRoll = counts[gesture]===4 ? 0 : up ? 1 : -1
    let index = 0, nJoints = 0
    function ring(rx, rz, shade, nailAt = -1, row = null) {
      const thumb = index>=bases[4]
      // Opposition rolls the thumb. Keep the single IP crease on the pad
      // opposite the nail, even when the distal phalanx faces the camera.
      const roll = thumb ? thumbRoll : 0
      if (counts[gesture]<4 && (nailAt===.32 || nailAt===.58 || nailAt===.88))
        joints[nJoints++].set(p.x,p.y,p.z,rx)
      for (let j=0; j<sides; j++) {
        if (row?.[j]===-1) continue
        const a = j*2*PI/sides, x = cos(a), z = sin(a)
        const side = roll ? -roll*z : x, front = roll ? roll*x : z
        const plate = nailAt > .79 && front < -.6 && (side/.72)**2 + ((nailAt-.9)/.098)**2 < 1
        const tint = plate ? nail : skin
        const light = plate ? 1 : 1-(1-shade)*Math.max(0,front)
        const dx = x*(rx+(plate && roll ? .3 : 0))
        // The fleshy heel of the thumb and the little-finger pad flank a shallow hollow.
        const heel = nailAt===-1 && z>0
          ? smoothstep(p.y,0,24)*(1-smoothstep(p.y,36,72))*(18*x*x+3*x-5) : 0
        const flatten = nailAt > 0 ? 1+.19*x*x : 1
        const dz = z*(rz*flatten+heel+(plate && !roll ? .3 : 0))
        if (row===edge) {
          const [kx,ky,kz] = knuckles[Math.min(j,sides-j)]
          position.setXYZ(index,kx,ky,j>12 ? -kz : kz)
        } else position.setXYZ(index, p.x+u.x*dx+v.x*dz, p.y+u.y*dx+v.y*dz, p.z+u.z*dx+v.z*dz)
        pad.setXYZW(index,side,nailAt,front,thumb ? 1 : 0)
        color.setXYZ(index++, tint.r*light, tint.g*light, tint.b*light)
      }
    }
    v.set(0,0,1)
    arm.forEach(([y,rx,rz],i) => {
      // The palm pivots at the wrist. Keep the elbow on the same side.
      const angle = -wave*smoothstep(-y,0,45)-(up ? .84*smoothstep(-y,-35,54) : 0)
      const c = cos(angle), s = sin(angle)
      const x = Math.min(0,y)*.13 - 8*smoothstep(-y,18,92)
      p.set(c*x-s*y, s*x+c*y, Math.min(0,y)*.07)
      u.set(c,s,0)
      // The sleeve shades the forearm, and the window falls off below the wrist.
      ring(rx,rz,y>=0 ? (y===0 ? .83 : 1) : .83-.22*Math.min(1,-y/285),-1,palm[i])
    })
    for (const web of webs) {
      p.fromBufferAttribute(position,web[0])
      for (let j=1; j<=3; j++) {
        position.setXYZ(index,p.x,p.y+(j===2 ? 6 : 3),p.z*(1-.5*j))
        pad.setXYZ(index,0,-1,1-.5*j)
        color.setXYZ(index++,skin.r*.76,skin.g*.76,skin.b*.76)
      }
    }
    digits.forEach(([x,y,length,radius,spread,mcp,pip,dip,yaw,depth], i) => {
      const raised = i < counts[gesture]
      const spreadAngle = raised ? (gesture==='two' ? [.22,-.15][i] : spread)*open : 0
      // Raised digits enter relaxed. Their three joint angles add up, so a
      // half-closed fist here would present the tips end-on during the lift.
      const bend = raised ? .12*(1-open)+.035+i*.015 + wave*(.08+i*.05) : 1
      const c = cos(spreadAngle), s = sin(spreadAngle)
      const inward = raised ? 0 : sin(yaw), forward = raised ? 1 : cos(yaw)
      u.set(c*forward,-s,-inward)
      p.set(x,y-length*.1,raised ? 0 : depth)
      let prev = -.1, angle = 0
      index = bases[i]+2*sides
      for (const [f,r,shade=1] of profile) {
        const next = bend*(mcp*smoothstep(f,-.1,.13) + pip*smoothstep(f,.31,.65) + dip*smoothstep(f,.64,.88))
        const mid = (angle+next)/2, step = (f-prev)*length
        p.x += step*(s*cos(mid)+inward*sin(mid))
        p.y += step*c*cos(mid)
        p.z += step*forward*sin(mid)
        v.set(-s*sin(next)+inward*cos(next),-c*sin(next),forward*cos(next))
        if (f>=.16) {
          // Fingers emerge from the palm in shadow. Fade it out over the proximal phalanx.
          const web = 1-.34*Math.max(0,1-(f-.16)/.42)
          // The knuckles catch the window light between the two creases.
          const knuckle = 1+.09*Math.exp(-(((f-.32)/.07)**2))+.07*Math.exp(-(((f-.63)/.06)**2))
          ring(radius*r,radius*r*.94,(.65+.35*shade)*web*knuckle,f)
        }
        prev = f
        angle = next
      }
    })
    // Oppose the thumb across the curled fingers, or extend it radially.
    const thumb = up ? [[9,23,0],[27,31,6],[43,44,15],[65,54,19],[89,55,27]]
      : counts[gesture]===4 ? [[9,20,0],[21,38,6],[40,48,11],[53+4*open,65,15],[58+10*open,83,16]]
      : [[9,20,0],[22,34,8],[32,45,28],[21,53,47],[-5-4*counts[gesture],62,59-4*counts[gesture]]]
    const path = new THREE.CatmullRomCurve3(thumb.map(pt => new THREE.Vector3(...pt)))
    index = bases[4]+2*sides
    u.set(1,-1,0)
    for (const [f,r,shade=1] of profile) {
      if (f<.47) continue
      const t = (f+.1)/1.1
      path.getPoint(t,p)
      const axis = path.getTangent(t)
      // Transport the cross section through the bend toward the camera.
      u.addScaledVector(axis,-u.dot(axis)).normalize()
      v.crossVectors(u,axis)
      const radius = (f<.58 ? .98-1.25*(f-.47) : r)*(up ? 12 : 10.4)
      ring(radius,radius,f<.58 ? 1 : .65+.35*shade,f)
    }
    roots.forEach((root,digit) => {
      const base = bases[digit]
      for (let j=0; j<sides; j++) {
        const h = j*root.length/sides, k = Math.floor(h)
        p.fromBufferAttribute(position,root[k])
        if (h!==k) p.lerp(u.fromBufferAttribute(position,root[(k+1)%root.length]),h-k)
        v.fromBufferAttribute(position,base+2*sides+j)
        for (let row=0; row<2; row++) {
          const t = (row+1)/3, idx = base+row*sides+j
          u.lerpVectors(p,v,t)
          // Thenar eminence on the palm side, soft pads below the digits.
          const depth = sin(j*2*PI/sides)
          if (digit<4) u.x -= .98*cos(j*2*PI/sides)
          u.z += digit===4 ? 4.5*Math.max(0,depth) : 1.25*depth
          position.setXYZ(idx,u.x,u.y,u.z)
          pad.setXYZ(idx,cos(j*2*PI/sides),t-1,depth)
          color.setXYZ(idx,skin.r,skin.g,skin.b)
        }
      }
    })
    let offset = 0
    for (const [i,neighbors] of weld) {
      p.fromBufferAttribute(position,i)
      u.set(0,0,0)
      for (const j of neighbors) u.add(v.fromBufferAttribute(position,j))
      p.lerp(u.multiplyScalar(1/neighbors.length),.68).toArray(smooth,offset)
      offset += 3
    }
    offset = 0
    for (const i of weld.keys()) {
      position.setXYZ(i,smooth[offset],smooth[offset+1],smooth[offset+2])
      offset += 3
    }
    mesh.computeVertexNormals()
    // Estimate soft contact occlusion from the solid angle of each phalanx.
    // Only curled poses need this pass, baked once when the pose changes.
    if (nJoints) for (let i=0; i<index; i++) {
      p.fromBufferAttribute(position,i)
      u.fromBufferAttribute(mesh.attributes.normal,i)
      let occlusion = 0
      for (const joint of joints) {
        v.subVectors(joint,p)
        const facing = v.dot(u)+.18*joint.w
        if (facing<=0) continue
        const d2 = 1+v.lengthSq()
        occlusion += facing/Math.sqrt(d2)*Math.min(1,joint.w*joint.w/d2)
      }
      const visible = 1-Math.min(.68,.63*occlusion)
      color.setXYZ(i,color.getX(i)*visible,color.getY(i)*visible,color.getZ(i)*visible)
    }
    // Orthographic registration in mm. The thumb rotates by a quarter turn
    // on opposition. Follow its nail and pad around each ring, never the camera.
    if (mappedRoll!==thumbRoll) {
      const thumb = bases[4]+2*sides
      const rest = mesh.attributes.rest || position
      for (let i=mappedRoll===undefined ? 0 : thumb; i<count; i++) {
        const j = (i-thumb)%sides
        const k = i<thumb ? i : i-j+(j+sides+thumbRoll*sides/4)%sides
        uv.setXY(i,(95+rest.getX(k))/360,(195-rest.getY(k))/480)
      }
      uv.needsUpdate = pad.needsUpdate = true
      mappedRoll = thumbRoll
    }
    position.needsUpdate = color.needsUpdate = true
  }
  // Grain and palm lines follow material points rather than the varying pose.
  pose('open_palm',1,0)
  mesh.setAttribute('rest',position.clone())
  return {mesh, pose}
}

export function createHand(scene,renderer) {
  let hand, surface, last, amount, lastWave, readyAt, disposed = false
  const elbow = new THREE.Vector3(), opposite = elbow.clone()
  const swing = new THREE.Quaternion(), angles = new THREE.Euler()
  const uniforms = {handMap:{value:null},detail:{value:0}}
  // The portrait is already ready. Decode the optional map independently,
  // warm the GPU outside the animation loop and blend in a late arrival.
  if (typeof Image!=='undefined') new THREE.TextureLoader().loadAsync('./hand.webp').then(map => {
    if (disposed || map.image.width!==1086 || map.image.height!==1448) return map.dispose()
    map.flipY = false
    map.colorSpace = THREE.SRGBColorSpace
    const upload = () => {
      if (disposed) return map.dispose()
      try { renderer?.initTexture?.(map) } catch { return map.dispose() }
      uniforms.handMap.value = map
      readyAt = performance.now()
    }
    if (globalThis.requestIdleCallback) requestIdleCallback(upload,{timeout:1000})
    else setTimeout(upload,0)
  }, () => {}) // An older bundle or offline cache still has the base material.
  return {
    update({cue,now,move,mode,shoulderMotion,emphasis=0}) {
      const gesture = cue?.gesture
      const t = (now-cue?.at)/1000
      const duration = mode==='calm' ? 4 : 3.2
      if (!Object.hasOwn(counts,gesture) || !(t>=0 && t<duration)) {
        if (hand) hand.visible = false
        return
      }
      if (!hand) {
        surface = geometry()
        hand = new THREE.Mesh(surface.mesh,new THREE.ShaderMaterial({uniforms,vertexColors:true,vertexShader,fragmentShader}))
        hand.scale.setScalar(3)
        hand.frustumCulled = false
        scene.add(hand)
      }
      hand.visible = true
      if (uniforms.handMap.value) uniforms.detail.value = move ? smoothstep(now-readyAt,0,200) : 1
      const rise = move ? smoothstep(t,0,.53)*smoothstep(duration-t,0,.55) : 1
      const up = gesture==='thumbs_up'
      const open = move && !up ? smoothstep(t,0,.55)*smoothstep(duration-t,0,.49) : 1
      const wave = gesture==='wave' ? .142*sin(7*t+.38*sin(3.4*t))*move*open : 0
      if (last!==gesture || amount!==open || wave!==lastWave) surface.pose(gesture,open,wave)
      last = gesture
      lastWave = wave
      amount = open
      // Lift in an arc toward the camera, turning the palm as the wrist rises.
      const turn = move*(1-rise)
      if (up) hand.rotation.set(1.1-.10*turn,.39+.15*turn,1.2-.12*turn,'ZXY')
      else hand.rotation.set(-.055+.28*wave-.095*turn,-.07-.23*turn,.055+wave-.068*turn,'XYZ')
      hand.position.set((up ? -343 : -386)+100*wave-48*(1-rise)**2,
        -1300+rise*(up ? 1080 : 888),(up ? 290 : 174)-110*turn)
      if (move && shoulderMotion) {
        // The first forearm ring centres the elbow. Translate with the torso
        // and rotate about that joint, keeping the forearm at its fitted length.
        const vertices = hand.geometry.attributes.position
        elbow.fromBufferAttribute(vertices,0).lerp(opposite.fromBufferAttribute(vertices,sides/2),.5)
          .multiply(hand.scale).applyQuaternion(hand.quaternion)
        hand.position.addScaledVector(shoulderMotion,rise).add(elbow)
        // Counter some shoulder travel at the elbow, especially during the
        // wide wave. Reach once and settle onto the smoothed voice envelope.
        const follow = gesture==='wave' ? .28 : .8
        const counter = (1-follow)*rise/elbow.length()
        const extension = 1-smoothstep(t,.55,1.55)
        const reach = move*rise*follow*(.8*extension+.7*emphasis)
        swing.setFromEuler(angles.set(.058*reach-counter*shoulderMotion.z,
          .01*reach,counter*shoulderMotion.x-.018*reach))
        hand.quaternion.premultiply(swing)
        hand.position.sub(elbow.applyQuaternion(swing))
        // Present the thumb, then relax the forearm roll from 12° to 4°.
        // The transformed wrist-to-elbow axis keeps both joints in place.
        if (up) hand.rotateOnWorldAxis(elbow.normalize(),-move*rise*(.07+.14*extension))
      }
    },
    dispose() {
      disposed = true
      uniforms.handMap.value?.dispose()
      if (!hand) return
      scene.remove(hand)
      hand.geometry.dispose()
      hand.material.dispose()
    }
  }
}
