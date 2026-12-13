const $ = id => document.getElementById(id)
const status = text => { $('status').textContent = text }
const choice = () => document.querySelector('input[name=model]:checked')
let active, speed = 1

function update() {
  const wantsGPU = $('gpu').checked
  $('credits').hidden = !wantsGPU
  $('begin').disabled = !choice() || (wantsGPU && !$('balance').checked)
  $('begin').textContent = wantsGPU ? 'GPU 켜고 시작' : '음성으로 시작'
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
    $('googleNotice').hidden = $('link').hidden
    $('gpu').disabled = !options.colab || !options.linked
    $('gpuNote').textContent = !options.colab ? 'Colab 연결 설정이 필요해요. 음성 모드에서는 GPU를 사용하지 않아요.'
      : !options.linked ? '얼굴을 보려면 먼저 Colab 계정을 연결하세요.'
      : '얼굴 모드는 Colab 컴퓨팅 단위를 사용해요. 응답 음성을 Colab으로 보내 입 모양을 만들어요.'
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
  active = null
  clearInterval(s.timer)
  clearTimeout(s.wait)
  cancelAnimationFrame(s.raf)
  if (s.mic) s.mic.port.onmessage = null
  s.stream?.getTracks().forEach(t => t.stop())
  s.ctx?.close()
  if (s.ws?.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({type:'stop'}))
  s.ws?.close()
  $('face').removeAttribute('src')
  $('face').hidden = true
  $('sound').hidden = false
  $('user').textContent = $('tutor').textContent = ''
  $('practice').hidden = true
  $('setup').hidden = false
  $('privacy').hidden = false
  $('balance').checked = false
  update()
  clock(480)
  status(message)
}
window.addEventListener('pagehide', () => stop('연습을 마쳤어요.'))
document.addEventListener('visibilitychange', () => {
  if (document.hidden && active?.ws) stop('화면을 벗어나 음성 연결을 종료했어요.')
})
$('finish').onclick = () => stop('연습을 마쳤어요.')

function clock(seconds) {
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  $('clock').textContent = mm + ':' + String(seconds % 60).padStart(2, '0')
  $('progress').value = seconds
}

function state(s, phase, message) {
  s.phase = phase
  const idle = phase === 'idle'
  $('talk').disabled = !idle && phase !== 'talk'
  $('talk').textContent = phase === 'talk' ? '전송' : '말하기'
  $('speed').disabled = !idle
  $('repeat').disabled = !idle || !s.chunks.length
  if (!$('face').src) {
    $('soundLabel').textContent = ({idle:'À vous.',talk:'Je vous écoute.',play:'Camille',wait:'Un instant…'})[phase] || 'Bonjour.'
  }
  status(message)
}

function watch(s, ms) {
  clearTimeout(s.wait)
  s.wait = setTimeout(() => {
    if (active === s) stop('응답 대기 시간이 지났어요. 연결을 종료했습니다.')
  }, ms)
}

function send(s, type) {
  if (s.ws.readyState === WebSocket.OPEN) s.ws.send(JSON.stringify({type}))
}

function mute(s, flush) {
  s.mic.port.postMessage(flush ? 'end' : 'cancel')
  s.track.enabled = false
  s.flushing = flush
}

$('talk').onclick = async () => {
  const s = active
  if (s?.phase === 'talk') {
    mute(s, true)
    state(s, 'wait', '생각 중')
    watch(s, 45000)
  } else if (s?.phase === 'idle') {
    state(s, 'starting', '마이크 준비 중')
    try {
      await s.ctx.resume()
      if (active !== s || s.phase !== 'starting') return
      if (!s.stream) {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}
        })
        if (active !== s || s.phase !== 'starting') {
          stream.getTracks().forEach(t => t.stop())
          return
        }
        s.stream = stream
        s.track = stream.getAudioTracks()[0]
        s.track.onended = () => {
          if (active === s) stop('마이크 연결이 끊겼어요.')
        }
        s.ctx.createMediaStreamSource(stream).connect(s.mic).connect(s.ctx.destination)
      }
      s.chunks = []
      s.next = 0
      s.done = false
      $('user').textContent = $('tutor').textContent = ''
      send(s, 'start')
      s.track.enabled = true
      s.mic.port.postMessage('start')
      state(s, 'talk', '듣는 중 · 다 말하면 전송을 누르세요')
    } catch (error) {
      if (active === s) stop(error.name === 'NotAllowedError'
        ? '브라우저에서 마이크 사용을 허용해 주세요.' : '마이크를 시작할 수 없어요.')
    }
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

function tick(s) {
  if (active !== s) return
  const now = s.ctx.currentTime
  let latest
  while (s.video.length && s.video[0].at <= now) latest = s.video.shift()
  if (latest) {
    $('face').src = latest.image.src
    $('face').hidden = false
    $('sound').hidden = true
  }
  if (s.done && now >= s.next) {
    s.raf = 0
    if (s.idle) $('face').src = s.idle
    state(s, 'idle', s.chunks.length ? '내 차례' : '음성 응답이 없어요. 다시 말해 주세요.')
    return
  }
  s.raf = requestAnimationFrame(() => tick(s))
}

function queue(s, packet) {
  const bytes = atob(packet.data)
  if (!bytes.length || bytes.length % 2) throw Error()
  const buf = s.ctx.createBuffer(1, bytes.length / 2, s.rate)
  const floats = buf.getChannelData(0)
  for (let i = 0; i < floats.length; i++) {
    const v = bytes.charCodeAt(2*i) | (bytes.charCodeAt(2*i+1) << 8)
    floats[i] = (v >= 32768 ? v - 65536 : v) / 32768
  }
  const src = s.ctx.createBufferSource()
  src.buffer = buf
  src.playbackRate.value = speed
  src.connect(s.ctx.destination)
  const start = Math.max(s.next, s.ctx.currentTime + (s.next ? 0.005 : 0.16))
  if (packet.frames?.length) {
    const fps = packet.fps || packet.frames.length / buf.duration
    packet.frames.forEach((jpeg,i) => {
      if (i / fps >= buf.duration) return
      const image = new Image()
      image.src = 'data:image/jpeg;base64,' + jpeg
      s.video.push({at:start + i/(fps*speed), image})
    })
  }
  src.start(start)
  s.next = start + buf.duration / speed
  if (!s.raf) s.raf = requestAnimationFrame(() => tick(s))
}

$('repeat').onclick = async () => {
  const s = active
  if (s?.phase !== 'idle' || !s.chunks.length) return
  state(s, 'play', '다시 듣는 중')
  try {
    await s.ctx.resume()
    if (active !== s) return
    s.next = 0
    for (const chunk of s.chunks) queue(s, chunk)
  } catch {
    if (active === s) stop('다시 재생하지 못했어요.')
  }
}

function receive(s, msg) {
  switch (msg.type) {
    case 'status':
      status(msg.message)
      break
    case 'error':
      stop(msg.message || '대화 연결에 실패했어요.')
      break
    case 'ready': {
      if (s.timer || ![16000,24000].includes(msg.rate)) throw Error()
      clearTimeout(s.wait)
      s.rate = msg.rate
      if (msg.idle) {
        s.idle = 'data:image/jpeg;base64,' + msg.idle
        $('face').src = s.idle
        $('face').hidden = false
        $('sound').hidden = true
      }
      const until = Date.now() + 480000
      s.timer = setInterval(() => {
        const left = Math.ceil((until - Date.now()) / 1000)
        if (left <= 0) stop('오늘의 8분 연습을 마쳤어요.')
        else clock(left)
      }, 250)
      state(s, 'idle', '내 차례 · 말하기를 누르세요')
      break
    }
    case 'reply':
      if (s.phase === 'talk' || s.flushing) {
        mute(s, false)
        state(s, 'wait', '생각 중')
        watch(s, 45000)
      }
      break
    case 'caption': {
      if (!['user','tutor'].includes(msg.role)) return
      $(msg.role).textContent += msg.text
      const panel = $('captions')
      panel.scrollTop = panel.scrollHeight
      break
    }
    case 'audio':
      if (!s.rate) throw Error()
      if (s.phase === 'talk' || s.flushing) mute(s, false)
      if (s.phase !== 'play') {
        s.done = false
        state(s, 'play', '말하는 중')
      }
      watch(s, 45000)
      s.chunks.push(msg)
      queue(s, msg)
      break
    case 'end':
      if (s.phase === 'talk' || s.flushing) mute(s, false)
      clearTimeout(s.wait)
      s.done = true
      if (!s.raf) tick(s)
      break
  }
}

$('begin').onclick = async () => {
  if (active || !choice() || $('begin').disabled) return
  const s = active = {video:[], chunks:[], next:0}
  $('setup').hidden = true
  $('privacy').hidden = true
  $('practice').hidden = false
  state(s, 'opening', '오디오 준비 중')
  try {
    s.ctx = new AudioContext()
    await s.ctx.resume()
    if (active !== s) return
    await s.ctx.audioWorklet.addModule('./mic.js')
    if (active !== s) return
    s.mic = new AudioWorkletNode(s.ctx, 'mic', {channelCount:1, channelCountMode:'explicit'})
    const url = new URL('/api/live', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('provider', choice().value)
    url.searchParams.set('gpu', $('gpu').checked ? '1' : '0')
    state(s, 'opening', $('gpu').checked ? 'Colab GPU 준비 중' : '음성 모델 연결 중')
    watch(s, $('gpu').checked ? 840000 : 30000)
    const ws = s.ws = new WebSocket(url)
    s.mic.port.onmessage = ({data}) => {
      if (active !== s || ws.readyState !== WebSocket.OPEN) return
      if (data === 'end') {
        if (s.flushing) send(s, 'end')
        s.flushing = false
      } else if (s.phase === 'talk' || s.flushing) {
        if (ws.bufferedAmount > 128000) return stop('네트워크가 느려 전송을 중지했어요.')
        ws.send(data)
      }
    }
    ws.onmessage = ({data}) => {
      if (active !== s) return
      try { receive(s, JSON.parse(data)) } catch { stop('올바른 음성 응답을 받지 못했어요.') }
    }
    ws.onerror = ws.onclose = () => {
      if (active === s) stop('연결이 종료됐어요. 계정과 네트워크를 확인해 주세요.')
    }
  } catch {
    if (active === s) stop('음성 연결을 준비하지 못했어요. 최신 브라우저와 HTTPS 연결을 확인하세요.')
  }
}
