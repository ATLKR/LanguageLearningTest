import test from 'node:test'
import assert from 'node:assert/strict'
import * as THREE from 'three'
import {createHand} from './hand.js'

test('the studio camera sees the requested finger count and a continuous wrist below the frame', () => {
  const scene = new THREE.Scene()
  const hand = createHand(scene)
  const camera = new THREE.PerspectiveCamera(360/Math.PI*Math.atan(1570/4500),1,100,7000)
  camera.position.set(-35,78,2250)
  camera.updateMatrixWorld()
  const ray = new THREE.Raycaster()
  for (const [gesture,count] of Object.entries({one:1,two:2,three:3,open_palm:4,wave:4,thumbs_up:1})) {
    const cue = {gesture,at:0}
    hand.update({cue,now:1000,move:0})
    scene.updateMatrixWorld()
    const mesh = scene.getObjectByProperty('isMesh',true)
    assert.ok(mesh.visible)
    const bounds = new THREE.Box3().setFromObject(mesh,true)
    assert.ok(bounds.min.project(camera).y < -1)
    // Scan above the knuckles, below the little fingertip. An open palm has
    // four upright fingers plus the opposing thumb below this line.
    let silhouette = ''
    for (let x=0;x<160;x++) {
      ray.setFromCamera(new THREE.Vector2(x/160-1,count===4 ? -.16 : -.1),camera)
      silhouette += ray.intersectObject(mesh).length ? 'x' : ' '
    }
    assert.equal(silhouette.match(/x+/g)?.length,count,gesture)
    hand.update({cue,now:4200,move:1})
    assert.ok(!mesh.visible)
  }
  hand.dispose()
  assert.equal(scene.children.length,0)
})

test('gestures stay in the portrait crop through the rise, wrist turns and descent', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  const camera = new THREE.PerspectiveCamera(360/Math.PI*Math.atan(1610/4500),.8,100,7000)
  camera.position.set(-35,78,2250)
  camera.updateMatrixWorld()
  const p = new THREE.Vector3()
  for (const gesture of ['wave','one','two','three','open_palm','thumbs_up']) for (let now=0;now<3200;now+=40) {
    hand.update({cue:{gesture,at:0}, now, move:1})
    scene.updateMatrixWorld()
    const mesh = scene.children[0]
    const vertices = mesh.geometry.attributes.position
    for (let i=0; i<vertices.count; i++) {
      p.fromBufferAttribute(vertices,i).applyMatrix4(mesh.matrixWorld).project(camera)
      if (!now || now===3160) assert.ok(p.y < -1,gesture+' pops into the frame')
      if (p.y >= -1) assert.ok(p.x > -.98 && p.x < -.18, gesture+' outside its side of the frame at ' + now)
    }
  }
  hand.dispose()
})

test('raised digits point up throughout the lift and descent', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  for (const [gesture,count] of Object.entries({one:1,two:2,three:3,wave:4,open_palm:4})) {
    for (const now of [240,320,360,440,2800,2880,2960]) {
      hand.update({cue:{gesture,at:0},now,move:1})
      const mesh = scene.children[0], {pad,position} = mesh.geometry.attributes
      // Compare the centre of each tip with its distal joint in camera space.
      const rings = []
      for (let i=0; i<pad.count; i++) {
        const f = pad.getY(i)
        if (f!==1 && Math.abs(f-.76)>.001) continue
        if (f!==pad.getY(i-1)) rings.push(new THREE.Vector3())
        rings.at(-1).add(new THREE.Vector3().fromBufferAttribute(position,i))
      }
      for (let j=0; j<2*count; j+=2) {
        const direction = rings[j+1].sub(rings[j]).normalize().applyQuaternion(mesh.quaternion)
        assert.ok(direction.y>Math.SQRT1_2,gesture+' finger points toward the camera at '+now)
      }
    }
  }
  hand.dispose()
})

test('the palm and all five digits form one closed, consistently wound skin', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  hand.update({cue:{gesture:'thumbs_up',at:0},now:1000,move:0})
  const {index,attributes:{position}} = scene.children[0].geometry
  const neighbors = Array.from({length:position.count}, () => new Set())
  for (let i=0; i<index.count; i++) {
    const a = index.getX(i), b = index.getX(i%3===2 ? i-2 : i+1)
    assert.ok(a!==b && !neighbors[a].has(b))
    neighbors[a].add(b)
  }
  const visited = new Set([0])
  for (const a of visited) for (const b of neighbors[a]) {
    assert.ok(neighbors[b].has(a),'edge does not have an opposing face')
    visited.add(b)
  }
  assert.equal(visited.size,position.count)
  assert.equal(position.count-index.count/2+index.count/3,2)
  const a = new THREE.Vector3(), b = a.clone(), c = a.clone()
  for (const gesture of ['one','two','three','wave','thumbs_up','open_palm']) {
    hand.update({cue:{gesture,at:0},now:1000,move:1})
    let volume = 0
    for (let i=0; i<index.count; i+=3) {
      a.fromBufferAttribute(position,index.getX(i))
      b.fromBufferAttribute(position,index.getX(i+1)).sub(a)
      c.fromBufferAttribute(position,index.getX(i+2)).sub(a)
      b.cross(c)
      assert.ok(b.lengthSq()>0,'collapsed face in '+gesture)
      volume += a.dot(b)/6
    }
    assert.ok(Number.isFinite(volume) && volume>0,gesture)
  }
  hand.dispose()
})

test('the four curled fingers converge and stack below a raised thumb', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  hand.update({cue:{gesture:'thumbs_up',at:0},now:1000,move:0})
  scene.updateMatrixWorld()
  const mesh = scene.children[0]
  const {pad,position} = mesh.geometry.attributes
  // The index through little finger tips form a vertical stack. The thumb
  // projects well above it, distinct from raising an index finger.
  const heights = []
  for (let i=0; i<pad.count; i++) if (pad.getY(i)===1 && pad.getY(i-1)!==1) {
    heights.push(new THREE.Vector3().fromBufferAttribute(position,i).applyMatrix4(mesh.matrixWorld).y)
  }
  assert.equal(heights.length,5)
  assert.ok(heights[4]>heights[0]+130)
  for (let i=1;i<4;i++) assert.ok(heights[i-1]>heights[i]+35)
  const span = f => {
    const centers = []
    for (let i=0; i<pad.count; i++) if (Math.abs(pad.getY(i)-f)<.001 && !pad.getW(i)) {
      if (Math.abs(pad.getY(i-1)-f)>.001) centers.push([])
      centers.at(-1).push(position.getX(i))
    }
    const mean = points => points.reduce((a,b)=>a+b,0)/points.length
    return mean(centers[0])-mean(centers[3])
  }
  assert.ok(span(.47)<span(.16)-4,'knuckles converge as the fingers curl')
  hand.dispose()
})

test('the thumbnail faces out when opposed and the skin coordinates stay anchored', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  let initial
  for (const gesture of ['open_palm','thumbs_up','two','wave']) {
    hand.update({cue:{gesture,at:0},now:1000,move:1})
    const mesh = scene.children[0]
    const {pad,normal,rest,uv} = mesh.geometry.attributes
    initial ??= rest.array.slice()
    assert.deepEqual(rest.array,initial)
    let nail
    for (let i=0; i<pad.count; i++) {
      assert.ok(uv.getX(i)>0 && uv.getX(i)<.5 && uv.getY(i)>0 && uv.getY(i)<=1)
      if (pad.getW(i)===1 && Math.abs(pad.getY(i)-.88)<.01 && pad.getZ(i)<-.99) {
        // The same nail bed must stay registered through both directions of roll.
        assert.ok(Math.abs((1-uv.getX(i))*1086-607)<1)
        assert.ok(Math.abs(uv.getY(i)*1448-361)<1)
        nail = new THREE.Vector3().fromBufferAttribute(normal,i).applyQuaternion(mesh.quaternion)
      }
    }
    const opposed = gesture==='thumbs_up' || gesture==='two'
    assert.ok(opposed ? nail.z>.8 : nail.z<-.8,gesture)
  }
  hand.dispose()
})

test('the elbow follows the shoulder while the wrist pivots without stretching', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  const motion = new THREE.Vector3(36,-20,24)
  for (const gesture of ['two','thumbs_up','wave']) {
    function frame(shoulderMotion,emphasis,move=1) {
      hand.update({cue:{gesture,at:0},now:1800,move,shoulderMotion,emphasis})
      scene.updateMatrixWorld()
      const mesh = scene.children[0], {position} = mesh.geometry.attributes
      const elbow = new THREE.Vector3(), point = elbow.clone()
      for (let i=0;i<24;i++) elbow.add(point.fromBufferAttribute(position,i))
      elbow.divideScalar(24).applyMatrix4(mesh.matrixWorld)
      return {elbow,wrist:mesh.position.clone(),length:elbow.distanceTo(mesh.position)}
    }
    const start = frame(new THREE.Vector3(),0), shifted = frame(motion,0), accented = frame(motion,1)
    assert.ok(shifted.elbow.distanceTo(start.elbow.clone().add(motion))<.001)
    assert.ok(shifted.wrist.x>start.wrist.x && shifted.wrist.x<start.wrist.x+motion.x)
    assert.ok(accented.elbow.distanceTo(shifted.elbow)<.001 && accented.wrist.z>shifted.wrist.z)
    for (const pose of [shifted,accented]) assert.ok(Math.abs(pose.length-start.length)<.001)
    assert.deepEqual(frame(motion,1,0),frame(new THREE.Vector3(),0,0))
  }
  hand.dispose()
})

test('the thumb rolls toward the camera once, then settles around the forearm axis', () => {
  const scene = new THREE.Scene(), hand = createHand(scene)
  const cue = {gesture:'thumbs_up',at:0}, shoulderMotion = new THREE.Vector3()
  function pose(now,move=1) {
    hand.update({cue,now,move,shoulderMotion})
    const mesh = scene.children[0], {position} = mesh.geometry.attributes
    const axis = new THREE.Vector3().fromBufferAttribute(position,0)
      .lerp(new THREE.Vector3().fromBufferAttribute(position,12),.5).applyQuaternion(mesh.quaternion)
    return {axis,rotation:mesh.quaternion.clone(),version:position.version}
  }
  const still = pose(560,0), reach = pose(560), hold = pose(1600)
  const angle = still.rotation.angleTo(hold.rotation)
  assert.ok(angle>.05 && angle<.09)
  assert.ok(still.rotation.angleTo(reach.rotation)>2*angle)
  assert.ok(still.axis.distanceTo(hold.axis)<.001)
  assert.equal(reach.version,hold.version)
  assert.deepEqual(hold,pose(2400))
  assert.deepEqual(still,pose(2400,0))
  hand.dispose()
})

test('the optional skin loads off the render path and late uploads are discarded', async t => {
  const idle = [], uploads = [], disposed = []
  const renderer = {initTexture:map=>uploads.push(map)}
  globalThis.Image = class {}
  globalThis.requestIdleCallback = fn=>idle.push(fn)
  t.after(() => {
    delete globalThis.Image
    delete globalThis.requestIdleCallback
  })
  t.mock.method(THREE.TextureLoader.prototype,'loadAsync',async () => {
    const map = new THREE.Texture({width:1086,height:1448})
    map.addEventListener('dispose',()=>disposed.push(map))
    return map
  })
  const scene = new THREE.Scene(), hand = createHand(scene,renderer)
  const frame = () => hand.update({cue:{gesture:'two',at:0},now:1000,move:0})
  frame()
  const {handMap,detail} = scene.children[0].material.uniforms
  await Promise.resolve()
  assert.equal(handMap.value,null)
  assert.equal(detail.value,0)
  idle.shift()()
  frame()
  assert.equal(handMap.value,uploads[0])
  assert.equal(handMap.value.flipY,false)
  assert.equal(handMap.value.colorSpace,THREE.SRGBColorSpace)
  assert.equal(detail.value,1)
  hand.dispose()
  const late = createHand(scene,renderer)
  await Promise.resolve()
  late.dispose()
  idle.shift()()
  assert.equal(uploads.length,1)
  assert.equal(disposed.length,2)
})
