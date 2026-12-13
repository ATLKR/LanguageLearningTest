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
