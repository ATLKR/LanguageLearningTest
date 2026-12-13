const $ = id => document.getElementById(id)
const status = text => { $('status').textContent = text }
const choice = () => document.querySelector('input[name=model]:checked')
let active, scene, speed = 1

function fallback() {
  $('screen').classList.remove('live3d')
  const previous = scene
  scene = null
  previous?.dispose()
}

if (window.WebGLRenderingContext) {
  import('./dist/scene.js')
    .then(({createCamille}) => createCamille($('camille3d')))
    .then(model => {
      scene = model
      $('screen').classList.toggle('live3d', true)
    }).catch(fallback)
  $('camille3d').addEventListener('webglcontextlost', fallback)
  window.addEventListener('pagehide', event => { if (!event.persisted) fallback() })
}

function update() {
  const wantsGPU = $('gpu').checked
  $('credits').hidden = !wantsGPU
  $('gpuNote').hidden = !wantsGPU && !$('gpu').disabled
  $('begin').disabled = !choice() || (wantsGPU && !$('balance').checked)
  $('begin').textContent = wantsGPU ? 'GPU 켜고 수업 시작' : '수업 시작'
  $('cost').textContent = (choice()?.value === 'openai'
    ? 'Astra가 발화 후 음성·영상을 분석하고 GPT-Live가 답해요. 두 모델과 검색은 별도 과금돼요.'
    : 'Gemini 4 Live로 수업해요. 음성·영상과 검색은 사용량에 따라 과금돼요.') + ' 화면을 벗어나면 통화가 끝나요.'
}

async function loadOptions() {
  try {
    const r = await fetch('/api/options', {cache:'no-store'})
    if (r.status === 401) {
      $('access').hidden = $('login').hidden = false
      $('notice').textContent = '로그인 후 대화를 시작할 수 있어요.'
      return status('')
    }
    if (!r.ok) throw Error()
    const options = await r.json()
    if (options.owner !== true) {
      $('access').hidden = false
      if (options.ownerConfigured === false) {
        $('notice').textContent = '아직 소유자가 지정되지 않았어요. Worker의 OWNER_SUB에 계정 값을 설정해 주세요.'
        if (options.subject) {
          $('identity').hidden = false
          $('subject').textContent = options.subject
        }
      } else {
        $('notice').textContent = '소유자 계정만 연습할 수 있어요.'
        $('login').hidden = false
      }
      return status('')
    }
    $('settings').hidden = false
    const missing = []
    for (const radio of document.querySelectorAll('input[name=model]')) {
      radio.disabled = options[radio.value] !== true
      if (radio.disabled) missing.push(radio.parentElement.textContent)
      else if (!choice()) radio.checked = true
    }
    $('missing').textContent = missing.length ? missing.join(' · ') + ' API 키 미설정' : ''
    $('link').hidden = !options.colab || options.linked
    $('renew').hidden = !options.linked
    $('googleNotice').hidden = $('link').hidden
    $('gpu').disabled = !options.colab || !options.linked
    $('gpuNote').textContent = !options.colab ? '기본 대화에는 Colab이 필요 없어요.'
      : !options.linked ? '기본 대화는 바로 시작할 수 있어요. 정밀 립싱크는 Google 연결이 필요해요.'
      : (options.renewable ? '' : '장시간 사용하려면 아래에서 Google 연결을 갱신하세요. ') +
        'Colab 컴퓨팅 단위를 사용하고 응답 음성을 Colab으로 보내요.'
    update()
    status(choice() ? '' : '연결된 대화 모델이 없어요.')
  } catch {
    status('설정을 불러오지 못했어요. 로그인 상태를 확인하고 새로고침하세요.')
  }
}
$('setup').onchange = update
loadOptions()

function stop(message) {
  const s = active
  if (!s) return
  cameraOff(s)
  active = null
  clearInterval(s.timer)
  clearTimeout(s.wait)
  s.wake?.release().catch(() => {})
  $('cut').hidden = true
  if (s.mic) s.mic.port.onmessage = null
  s.stream?.getTracks().forEach(track => track.stop())
  s.ctx?.close()
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({type:'stop'}))
  s.ws?.close()
  $('user').textContent = $('tutor').textContent = ''
  $('lessonMode').hidden = true
  $('sources').hidden = true
  $('sources').textContent = ''
  $('practice').hidden = true
  $('setup').hidden = $('privacy').hidden = false
  $('balance').checked = false
  update()
  clock(0)
  status(message)
}
window.addEventListener('pagehide', () => stop('연습을 마쳤어요.'))
document.addEventListener('visibilitychange', () => {
  if (document.hidden && active) stop('화면을 벗어나 통화를 종료했어요.')
})
$('finish').onclick = () => stop('연습을 마쳤어요.')

function clock(seconds) {
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  $('clock').textContent = mm + ':' + String(seconds % 60).padStart(2, '0')
}

function controls(s) {
  const playing = s.sources.size > 0
  $('cut').hidden = !playing && !s.thinking
  $('talk').disabled = !s.rate || s.asking
  $('camera').disabled = !s.rate
  $('talk').textContent = s.muted ? '마이크 켜기' : '음소거'
  $('talk').classList.toggle('muted', s.muted)
  $('repeat').disabled = playing || s.turn || s.thinking || !s.chunks.length
  $('speed').disabled = playing || s.turn
  if (s.rate) status(s.asking ? '마이크 권한 확인 중' : s.thinking ? 'Camille이 답을 준비하고 있어요.' : s.muted ? '마이크 꺼짐' :
    playing ? '언제든 말을 걸어도 돼요.' : '마이크 켜짐 · 바로 말해 보세요.')
}

function send(s, type, fields) {
  if (s.ws.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({type, ...fields}))
}

function cameraOff(s, message) {
  const camera = s.camera
  s.camera = null
  clearInterval(camera?.timer)
  camera?.stream?.getTracks().forEach(track => track.stop())
  $('selfView').srcObject = null
  $('selfView').hidden = true
  $('camera').textContent = '카메라 켜기'
  $('camera').classList.remove('sharing')
  $('cameraNote').textContent = (message ? message + ' ' : '') + (s.provider === 'gemini'
    ? '카메라를 켜면 Google에 초당 최대 한 장을 보내요.'
    : '카메라를 켜면 말할 때 최근 화면을 Astra에 보내요.')
  if (camera?.enabled) send(s, 'camera', {enabled:false})
}

function shareFrame(s) {
  const view = $('selfView')
  if (active !== s || !s.camera?.enabled || s.camera.track.muted || document.hidden || view.readyState < 2 ||
      !view.videoWidth || !view.videoHeight || s.ws.bufferedAmount > 32000) return
  try {
    const canvas = s.camera.canvas
    const ratio = Math.min(1, 480 / Math.max(view.videoWidth, view.videoHeight))
    canvas.width = Math.round(view.videoWidth * ratio)
    canvas.height = Math.round(view.videoHeight * ratio)
    canvas.getContext('2d').drawImage(view, 0, 0, canvas.width, canvas.height)
    let data = canvas.toDataURL('image/jpeg', .6).split(',')[1]
    if (data?.length > 65536) data = canvas.toDataURL('image/jpeg', .35).split(',')[1]
    if (data && data.length <= 65536) send(s, 'video', {data})
  } catch {
    cameraOff(s, '영상을 보낼 수 없어 카메라를 껐어요.')
  }
}

$('camera').onclick = async () => {
  const s = active
  if (!s?.rate) return
  if (s.camera) return cameraOff(s)
  const camera = s.camera = {}
  const view = $('selfView')
  $('camera').textContent = '요청 취소'
  $('cameraNote').textContent = '카메라 권한 확인 중'
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio:false, video:{facingMode:'user', width:{ideal:640}, height:{ideal:480}}
    })
    if (s.camera !== camera) return stream.getTracks().forEach(track => track.stop())
    camera.stream = stream
    camera.track = stream.getVideoTracks()[0]
    camera.track.onended = () => {
      if (s.camera === camera) cameraOff(s, '카메라 연결이 끊겼어요. 음성으로 계속할 수 있어요.')
    }
    view.srcObject = stream
    view.hidden = false
    await view.play()
    if (s.camera !== camera) return
    camera.canvas = document.createElement('canvas')
    camera.enabled = true
    $('camera').textContent = '카메라 끄기'
    $('camera').classList.toggle('sharing', true)
    $('cameraNote').textContent = s.provider === 'gemini'
      ? 'Google에 영상 공유 중 · 음소거해도 계속돼요.'
      : 'Astra에 발화별 최근 영상 공유 · 음소거와 별개예요.'
    send(s, 'camera', {enabled:true})
    shareFrame(s)
    if (s.camera === camera) camera.timer = setInterval(() => shareFrame(s), 1050)
  } catch {
    if (s.camera === camera) cameraOff(s, '카메라 권한과 기기를 확인하세요. 음성으로 계속할 수 있어요.')
  }
}

function showMode(s, mode) {
  if (!['calm','conversation','immersion'].includes(mode)) return
  s.mode = mode
  $('lessonMode').textContent = '자동 · ' + mode[0].toUpperCase() + mode.slice(1)
  $('lessonMode').hidden = false
}

function showSources(links, suggestions) {
  if (!Array.isArray(links)) return
  const panel = $('sources')
  panel.textContent = ''
  if (suggestions) {
    // Only provider search suggestions go in this isolated, scriptless document.
    const frame = document.createElement('iframe')
    frame.title = 'Google 검색 제안'
    frame.sandbox = 'allow-popups allow-popups-to-escape-sandbox'
    frame.referrerPolicy = 'no-referrer'
    frame.srcdoc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'"><base target="_blank">` + suggestions
    panel.append(frame)
  }
  for (const link of links.slice(0,5)) {
    if (!URL.canParse(link?.url)) continue
    const url = new URL(link.url)
    if (url.protocol !== 'https:' || url.username || url.password) continue
    const a = document.createElement('a')
    a.href = url.href
    a.rel = 'noopener noreferrer'
    a.target = '_blank'
    a.textContent = link.title || url.hostname
    panel.append(a)
  }
  panel.hidden = !panel.childElementCount
}

function interrupt(s) {
  for (const src of s.sources) {
    src.onended = null
    src.stop()
  }
  s.sources.clear()
  s.anchors.clear()
  s.chunks.length = s.video.length = 0
  s.next = s.loud = s.output = 0
  s.turn = s.replay = false
  s.pose = null
  $('user').textContent = $('tutor').textContent = ''
  controls(s)
}

$('cut').onclick = () => {
  const s = active
  if (s?.thinking) {
    send(s, 'interrupt')
    s.thinking = false
    return interrupt(s)
  }
  if (!s?.sources.size) return
  if (!s.replay && s.turn) {
    send(s, 'interrupt')
    s.skipTurn = true
  }
  interrupt(s)
}

function micPacket(s, data) {
  if (active !== s || s.muted || !s.rate || s.ws.readyState !== WebSocket.OPEN) return
  if (s.ws.bufferedAmount > 128000) return stop('네트워크가 느려 전송을 중지했어요.')
  s.ws.send(data)
  // Continuous PCM includes the onset. Require 120 ms above the noise and echo floors.
  const samples = new Int16Array(data)
  let energy = 0
  for (const value of samples) energy += value * value
  s.input = Math.sqrt(energy / samples.length) / 32768
  // ponytail: calibrate steady room noise only. Variable background speech needs a dedicated VAD.
  if (s.provider === 'openai' && !s.sources.size) {
    const room = s.room
    room.push(s.input)
    if (room.length === 25) {
      const floor = Math.min(...room)
      if (floor < .06 && Math.max(...room) < floor * 1.5) s.noise = floor
      room.length = 0
    }
  }
  const speech = s.input > Math.max(.022, s.noise * 3, s.output * .3)
  if (!speech && !s.sources.size) s.noise += .04 * (s.input - s.noise)
  // The mic worklet emits 40 ms packets. Retain the onset in the Worker.
  if (s.provider === 'openai') {
    s.voiced = speech ? (s.voiced || 0) + 1 : 0
    if (!s.recording && s.voiced >= 3) {
      s.recording = true
      send(s, 'speech')
    }
    s.silence = speech ? 0 : (s.silence || 0) + 1
    if (s.recording && s.silence >= (s.mode === 'calm' ? 35 : s.mode === 'immersion' ? 16 : 24)) {
      s.recording = false
      send(s, 'pause')
    }
  }
  s.loud = speech && (s.sources.size || s.turn) ? s.loud + 1 : 0
  const now = s.ctx.currentTime
  if (s.loud >= 3) {
    if (!s.replay) {
      send(s, 'interrupt')
      s.quietUntil = now + .2
    }
    interrupt(s)
  } else if (speech && now < s.quietUntil) s.quietUntil = now + .2
}

async function connectMic(s) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}
  })
  if (active !== s) return stream.getTracks().forEach(t => t.stop())
  s.stream = stream
  s.track = stream.getAudioTracks()[0]
  s.track.enabled = false
  s.track.onended = () => {
    if (active === s) stop('마이크 연결이 끊겼어요.')
  }
  await s.ctx.audioWorklet.addModule('./mic.js')
  if (active !== s) return
  s.mic = new AudioWorkletNode(s.ctx, 'mic', {channelCount:1, channelCountMode:'explicit'})
  s.mic.port.onmessage = ({data}) => micPacket(s, data)
  s.ctx.createMediaStreamSource(stream).connect(s.mic).connect(s.ctx.destination)
}

function setMuted(s, muted) {
  s.muted = muted
  s.room = []
  s.recording = false
  s.voiced = s.silence = 0
  s.input = s.loud = 0
  s.track.enabled = !muted
  send(s, muted ? 'end' : 'start')
  s.mic.port.postMessage(muted ? 'cancel' : 'start')
  controls(s)
}

$('talk').onclick = async () => {
  const s = active
  if (!s?.rate || s.asking) return
  if (!s.muted) return setMuted(s, true)
  s.asking = true
  controls(s)
  try {
    await Promise.all([s.ctx.resume(), s.mic ? null : connectMic(s)])
    if (active !== s) return
    s.asking = false
    setMuted(s, false)
  } catch {
    if (active === s) stop('마이크 권한과 브라우저 설정을 확인하세요.')
  }
}

$('subs').onclick = () => {
  const hide = $('subs').getAttribute('aria-pressed') === 'true'
  $('captions').setAttribute('aria-hidden', String(hide))
  $('subs').setAttribute('aria-pressed', String(!hide))
  $('subs').textContent = hide ? '자막 꺼짐' : '자막 켜짐'
}
$('speed').onclick = () => {
  speed = speed === 1 ? 0.75 : 1
  $('speed').textContent = speed === 1 ? '1.0×' : '0.75×'
}

const maxFrameLag = .12 // Seconds behind the audio clock. Never delay speech for video.
function animate() {
  requestAnimationFrame(animate)
  const s = active
  const speaking = !!s?.sources.size
  let volume = 0, vowel = .4
  if (speaking) {
    s.meter.getFloatTimeDomainData(s.pcm)
    let energy = 0
    for (const value of s.pcm) energy += value * value
    const rms = Math.sqrt(energy / s.pcm.length)
    s.output = Math.max(s.output * .92, rms)
    volume = Math.min(1, rms * 7)
    if (scene) {
      s.meter.getByteFrequencyData(s.bins)
      const step = s.ctx.sampleRate / s.meter.fftSize
      let total = 0, weighted = 0
      for (let i = 1; i * step <= 4000; i++) {
        const power = s.bins[i] ** 4
        weighted += i * step * power
        total += power
      }
      if (total) vowel = Math.min(1, weighted / total / 2200)
    }
  } else if (s) s.output = 0
  const userVoice = Math.min(1, (s?.input || 0) * 8)
  if (s?.gpu) {
    const now = s.ctx.currentTime
    for (const [id, at] of s.anchors) if (now-at > 1) s.anchors.delete(id)
    while (s.video.length && s.video[0].at <= now) s.pose = s.video.shift()
    if (!speaking || (s.pose && now-s.pose.at > maxFrameLag)) s.pose = null
  }
  try {
    scene?.update({ speaking, listening:!s || !s.muted, volume, vowel, userVoice, pose:s?.pose?.data, mode:s?.mode })
  } catch { fallback() }
}
requestAnimationFrame(animate)

function play(s, buf, id) {
  const src = s.ctx.createBufferSource()
  src.buffer = buf
  src.playbackRate.value = speed
  src.connect(s.meter)
  const start = Math.max(s.next, s.ctx.currentTime + (s.sources.size ? .005 : (s.gpu && !s.replay ? .22 : .06)))
  src.onended = () => {
    if (active === s && s.sources.delete(src) && !s.sources.size) {
      s.replay = false
      controls(s)
    }
  }
  if (s.gpu && id != null) s.anchors.set(id, start)
  src.start(start)
  s.sources.add(src)
  s.next = start + buf.duration / speed
}

$('repeat').onclick = () => {
  const s = active
  if (!s || $('repeat').disabled) return
  s.replay = true
  s.anchors.clear()
  s.video.length = 0
  s.next = 0
  for (const buf of s.chunks) play(s, buf)
  controls(s)
}

function receive(s, msg) {
  const now = s.ctx.currentTime
  switch (msg.type) {
    case 'thinking':
      s.thinking = msg.active
      if (s.thinking) {
        $('avatarStatus').hidden = true
        $('user').textContent = $('tutor').textContent = ''
        $('sources').hidden = true
      }
      controls(s)
      break
    case 'mode':
      showMode(s, msg.mode)
      break
    case 'sources':
      showSources(msg.links, msg.suggestions)
      break
    case 'status':
      if (s.gpu || s.rate) {
        $('avatarStatus').hidden = false
        $('avatarStatus').textContent = msg.message
      } else status(msg.message)
      if (msg.gpu === false) {
        s.gpu = false
        s.anchors.clear()
        s.video.length = 0
        s.pose = null
      }
      break
    case 'error':
      stop(msg.message || '대화 연결에 실패했어요.')
      break
    case 'ready': {
      if (s.timer || (s.gpu && !msg.gpu) || ![16000,24000].includes(msg.rate)) throw Error()
      clearTimeout(s.wait)
      s.rate = msg.rate
      const started = performance.now()
      s.timer = setInterval(() => clock(Math.floor((performance.now()-started)/1000)), 1000)
      if (s.gpu) $('avatarStatus').textContent = 'Camille · GPU 립싱크 연결됨'
      if (s.mic) setMuted(s, false)
      else if (!s.silent) $('talk').onclick()
      else controls(s)
      break
    }
    case 'interrupt':
      if (!msg.ack) {
        s.skipTurn = false
        interrupt(s)
      }
      break
    case 'caption': {
      if (!['user','tutor'].includes(msg.role) || (msg.role === 'tutor' && (s.skipTurn || now < s.quietUntil))) break
      if (msg.role === 'user' && $('tutor').textContent && !s.turn) {
        $('user').textContent = $('tutor').textContent = ''
        $('sources').hidden = true
      }
      $(msg.role).textContent += msg.text
      const panel = $('captions')
      panel.scrollTop = panel.scrollHeight
      break
    }
    case 'audio': {
      if (s.skipTurn || now < s.quietUntil) break
      const bytes = atob(msg.data)
      if (!s.rate || !bytes.length || bytes.length % 2) throw Error()
      if (s.replay) interrupt(s)
      const buf = s.ctx.createBuffer(1, bytes.length / 2, s.rate)
      const floats = buf.getChannelData(0)
      for (let i = 0; i < floats.length; i++) {
        const v = bytes.charCodeAt(2*i) | (bytes.charCodeAt(2*i+1) << 8)
        floats[i] = (v >= 32768 ? v - 65536 : v) / 32768
      }
      if (!s.turn) s.chunks.length = 0
      s.turn = true
      s.chunks.push(buf)
      const first = !s.sources.size
      play(s, buf, msg.id)
      if (first) controls(s)
      break
    }
    case 'frames': {
      const start = s.anchors.get(msg.id)
      if (start == null || msg.fps !== 25 || !s.sources.size) break
      s.anchors.delete(msg.id)
      msg.frames.forEach((packed, i) => {
        const at = start + i / (msg.fps * speed)
        if (at >= now - maxFrameLag) s.video.push({ at, data:Uint8Array.from(atob(packed), c => c.charCodeAt(0)) })
      })
      s.video.sort((a,b) => a.at - b.at)
      break
    }
    case 'end':
      s.skipTurn = s.turn = false
      controls(s)
      break
  }
}

$('begin').onclick = async () => {
  if (active || !choice() || $('begin').disabled) return
  const s = active = {
    provider:choice().value, room:[],
    gpu:$('gpu').checked, muted:true, sources:new Set(), anchors:new Map(), video:[], chunks:[],
    next:0, input:0, output:0, noise:.003, loud:0, quietUntil:0, silent:$('startMuted').checked
  }
  $('setup').hidden = $('privacy').hidden = true
  $('practice').hidden = false
  $('avatarStatus').hidden = !s.gpu
  $('avatarStatus').textContent = ''
  showMode(s, 'conversation')
  cameraOff(s)
  controls(s)
  status(s.gpu || s.silent ? '오디오 준비 중' : '마이크 권한 확인 중')
  try {
    s.ctx = new AudioContext({latencyHint:'interactive'})
    navigator.wakeLock?.request('screen').then(lock => {
      if (active === s) s.wake = lock
      else return lock.release()
    }).catch(() => {})
    s.meter = s.ctx.createAnalyser()
    s.meter.connect(s.ctx.destination)
    s.pcm = new Float32Array(s.meter.fftSize)
    s.bins = new Uint8Array(s.meter.frequencyBinCount)
    await Promise.all([s.ctx.resume(), s.gpu || s.silent ? null : connectMic(s)])
    if (active !== s) return
    const url = new URL('/api/live', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('provider', s.provider)
    url.searchParams.set('gpu', s.gpu ? '1' : '0')
    url.searchParams.set('continuous', '1')
    status(s.gpu ? '얼굴이 준비되면 대화를 시작해요.' : '음성 모델 연결 중')
    s.wait = setTimeout(() => {
      if (active === s) stop('연결 준비 시간이 초과됐어요.')
    }, s.gpu ? 360000 : 40000)
    const ws = s.ws = new WebSocket(url)
    ws.onmessage = ({data}) => {
      if (active !== s) return
      try { receive(s, JSON.parse(data)) } catch { stop('올바른 음성 응답을 받지 못했어요.') }
    }
    ws.onerror = ws.onclose = () => {
      if (active === s) stop('연결이 종료됐어요. 계정과 네트워크를 확인해 주세요.')
    }
  } catch (error) {
    if (active === s) stop(error.name === 'NotAllowedError'
      ? '마이크 권한을 허용하거나 마이크 끄고 시작을 선택하세요.'
      : '음성 연결을 준비하지 못했어요. 브라우저와 마이크를 확인하세요.')
  }
}
