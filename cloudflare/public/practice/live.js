const $ = id => document.getElementById(id)
const status = text => { $('status').textContent = text }
// A learner who switches windows keeps the call running; the tab strip is the
// only place that says so.
const TAB = document.title
const tab = text => { document.title = text || TAB }
const choice = () => document.querySelector('input[name=model]:checked')
let active, parked, scene, preview, speed = 1, gpuReady = false, gpuWarm = null, gpuPoll = null
const roomKey = 'camille.room', recapKey = 'camille.recap', levelKey = 'camille.level'
const talkKey = 'camille.talk', keepKey = 'camille.keep', captionsKey = 'camille.captions'
const writingKey = 'camille.writing', gpuKey = 'camille.gpu'
const speedKey = 'camille.speed', speeds = [1, .75]
const levels = ['a1', 'b1', 'b2'], levelNames = { a1:'A1–A2', b1:'B1', b2:'B2–C1' }
const level = () => document.querySelector('input[name=level]:checked')?.value || 'a1'

// Remember the chosen level across visits; the Worker keeps only known ones.
function restoreLevel() {
  let saved
  try { saved = localStorage.getItem(levelKey) } catch { return }
  if (!levels.includes(saved)) return
  for (const radio of document.querySelectorAll('input[name=level]')) radio.checked = radio.value === saved
}

// A learner who needs the slow read needs it every visit, so the choice outlives
// the tab. Only the two offered rates are honoured.
function showSpeed() {
  const label = speed === 1 ? '1.0×' : '0.75×'
  $('speed').textContent = label
  // The visible text is a rate, not a name: a screen reader should say what the
  // control is as well as where it stands.
  $('speed').setAttribute('aria-label', '재생 속도 ' + label)
}
function restoreSpeed() {
  let saved
  try { saved = Number(localStorage.getItem(speedKey)) } catch { return }
  if (!speeds.includes(saved)) return
  speed = saved
  showSpeed()
}

// The fallback face has no phonemes, so two weighed bands stand in for what the
// ear hears: the share of low energy that sits near an open /a/ (F1 around
// 700 Hz) and how bright the whole spectrum is, which separates a spread /i/
// from a rounded /u/. Brightness alone opened /u/ as wide as /a/.
function mouth(bins, step) {
  let low = 0, open = 0, total = 0, weighted = 0
  let voiced = 0, voicedCount = 0, hiss = 0, hissCount = 0
  for (let i = 1; i * step <= 4000; i++) {
    const hz = i * step, power = bins[i] ** 4
    weighted += hz * power
    total += power
    if (hz <= 1000) {
      low += power
      if (hz >= 600) open += power
    }
    if (hz >= 200 && hz <= 900) { voiced += bins[i]; voicedCount++ }
    if (hz >= 2000) { hiss += bins[i]; hissCount++ }
  }
  const ramp = (v, from, to) => {
    const t = Math.min(1, Math.max(0, (v - from) / (to - from)))
    return t * t * (3 - 2 * t)
  }
  // A sibilant is loud above 2 kHz with little voice below 900 Hz, which spans
  // the first formant of every French vowel. Measured on "sou": 62/73 against
  // 147..184/119..139 for vowels. The difference of
  // the two bands is level-invariant, so a quiet room keeps the same verdict.
  // Without this the jaw opened to half on every "s".
  const voice = voicedCount ? voiced / voicedCount : 0
  const noise = hissCount ? hiss / hissCount : 0
  const sibilant = ramp(noise, 40, 70) * (1 - ramp(voice - noise, -10, 15))
  return {
    open: low ? Math.min(1, Math.max(0, (open / low - .05) / .5)) * (1 - sibilant) : 0,
    bright: total ? Math.min(1, weighted / total / 2200) : .4,
    // The scene keeps a bright vowel slightly open even when `open` is low, so
    // it needs to know when the brightness is hiss rather than a vowel.
    voice: 1 - sibilant,
  }
}

// The 600-1000 Hz share only sees low vowels, so /e/ and /o/ barely opened the
// jaw. F1 does track vowel height: LPC on 16 kHz decimated samples, roots by
// Durand-Kerner, lowest root under 1200 Hz with bandwidth under 400.
function f1Open(samples, rate) {
  const D = Math.max(2, Math.round(rate / 16000)), length = Math.floor(samples.length / D)
  if (length < 200) return 0
  const x = new Float64Array(length)
  let energy = 0
  for (let i = 0; i < length; i++) {
    let sum = 0
    for (let k = 0; k < D; k++) sum += samples[i * D + k]
    x[i] = sum / D
    energy += x[i] * x[i]
  }
  if (!(energy > 1e-6)) return 0
  for (let i = length - 1; i > 0; i--) x[i] -= .97 * x[i - 1]
  for (let i = 0; i < length; i++) x[i] *= .54 - .46 * Math.cos(2 * Math.PI * i / (length - 1))
  const order = 12, r = new Float64Array(order + 1)
  for (let lag = 0; lag <= order; lag++) {
    let sum = 0
    for (let i = lag; i < length; i++) sum += x[i] * x[i - lag]
    r[lag] = sum
  }
  if (!(r[0] > 1e-12)) return 0
  const a = new Float64Array(order + 1), temp = new Float64Array(order + 1)
  a[0] = 1
  let err = r[0]
  for (let i = 1; i <= order; i++) {
    let acc = r[i]
    for (let j = 1; j < i; j++) acc -= a[j] * r[i - j]
    const k = acc / err
    for (let j = 1; j < i; j++) temp[j] = a[j] - k * a[i - j]
    temp[i] = k
    for (let j = 1; j <= i; j++) a[j] = temp[j]
    err *= 1 - k * k
    if (!(err > 0)) return 0
  }
  // Durand-Kerner on z^p - a1 z^(p-1) - ... - ap.
  const zr = new Float64Array(order), zi = new Float64Array(order)
  for (let i = 0; i < order; i++) {
    const ang = 2 * Math.PI * i / order + .4
    zr[i] = .9 * Math.cos(ang)
    zi[i] = .9 * Math.sin(ang)
  }
  for (let iter = 0; iter < 30; iter++) {
    let delta = 0
    for (let k = 0; k < order; k++) {
      let pr = 1, pi = 0
      for (let n = 1; n <= order; n++) {
        const nr = pr * zr[k] - pi * zi[k] - a[n]
        pi = pr * zi[k] + pi * zr[k]
        pr = nr
      }
      let dr = 1, di = 0
      for (let j = 0; j < order; j++) {
        if (j === k) continue
        const rr = zr[k] - zr[j], ri = zi[k] - zi[j]
        const nr = dr * rr - di * ri
        di = dr * ri + di * rr
        dr = nr
      }
      const den = dr * dr + di * di
      if (!(den > 1e-18)) continue
      const qr = (pr * dr + pi * di) / den, qi = (pi * dr - pr * di) / den
      zr[k] -= qr
      zi[k] -= qi
      delta = Math.max(delta, Math.hypot(qr, qi))
    }
    if (delta < 1e-8) break
  }
  const hz = rate / D
  let f1 = 0
  for (let k = 0; k < order; k++) {
    if (zi[k] <= 0) continue
    const f = Math.atan2(zi[k], zr[k]) / (2 * Math.PI) * hz
    const bw = -Math.log(Math.max(1e-6, Math.hypot(zr[k], zi[k]))) * hz / Math.PI
    // Roots above 900 Hz are F2 of a closing mouth, not a taller jaw; the
    // mapping saturates at 900 anyway, and the band share covers /a/.
    if (f > 200 && f < 900 && bw < 400 && (!f1 || f < f1)) f1 = f
  }
  if (!f1) return 0
  // Female French values measured here: /i/ 268, /e/ 376, /o/ 418, /a/ 944 Hz.
  return Math.min(1, Math.pow(Math.max(0, (f1 - 300) / 600), .55))
}

function fallback() {
  active?.check?.clip?.stop()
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

// A finished lesson leaves one short line behind, so the next visit starts from it.
// A lesson you just left is not "지난 수업", and your own last sentence is the
// part worth re-reading, so both get their own line.
// French puts a space inside the guillemets, and a non-breaking one stops the
// closing mark from landing alone at the end of a wrapped line.
const quote = text => '«\u00A0' + text + '\u00A0»'

function recapText({ ms = 0, turns = 0, line = '', said = '', share = 0, level: at } = {}, justNow = false) {
  const minutes = Math.floor(ms / 60000), seconds = Math.round(ms / 1000) % 60
  return (justNow ? '방금 마친 수업' : '지난 수업') + ' · ' + (levelNames[at] ? levelNames[at] + ' · ' : '') +
    (minutes ? minutes + '분' + (seconds ? ' ' + seconds + '초' : '') : seconds + '초') +
    (turns ? ' · ' + turns + '번 주고받음' : '') + (share ? ' · 내가 ' + share + '% 말했어요' : '') +
    (line ? '\nCamille: ' + quote(line) : '') +
    (said ? '\n나: ' + quote(said) : '')
}

// How much of the talking was the learner's. Below twenty seconds of speech
// the ratio says more about a stumble than about practice, so it stays out.
function talkShare(me = 0, her = 0) {
  const total = me + her
  // Never claim all of it or none of it: someone else's voice was audible.
  return total >= 20000 ? Math.min(99, Math.max(1, Math.round(me / total * 100))) : 0
}

// Camille names the phrase she is teaching in guillemets. Those are the lines
// worth practising again, so they get a list of their own instead of one long line.
function recapPhrases(list) {
  return Array.isArray(list)
    ? list.filter(phrase => typeof phrase === 'string' && phrase.trim()).slice(0, 4) : []
}

// A lesson transcript is opt-in: the privacy note promises the conversation is
// not stored, so this only runs when the learner switched it on, and the log is
// capped so a long lesson cannot fill the browser.
function note(s, role, text) {
  // The line just finished, so a screen reader gets it whole.
  $('announce').textContent = (text || '').trim()
    ? (role === 'user' ? '나: ' : 'Camille: ') + (text || '').trim() : ''
  const line = (text || '').replace(/\s+/g, ' ').trim()
  if (!s || !line) return
  s.log ||= []
  const last = s.log.at(-1)
  if (last && last.role === role && last.text === line) return
  s.log.push({ role, text: line })
  if (s.log.length > 80) s.log.splice(0, s.log.length - 80)
  saveTalk(s)
}

function showTalk() {
  let kept = []
  try { kept = JSON.parse(localStorage.getItem(talkKey)) || [] } catch { kept = [] }
  const lines = (Array.isArray(kept) ? kept : []).filter(line =>
    line && (line.role === 'user' || line.role === 'tutor') && typeof line.text === 'string')
  $('lastTalk').textContent = lines.slice(-60)
    .map(line => (line.role === 'user' ? '나: ' : 'Camille: ') + line.text).join('\n')
}

// The copy is written as the lesson goes, so closing the tab or losing the
// connection keeps what the learner chose to keep. Off means off.
function saveTalk(s) {
  if (!$('keepTalk').checked || !s?.log?.length) return
  try { localStorage.setItem(talkKey, JSON.stringify(s.log.slice(-60))) } catch { /* optional */ }
  showTalk()
}

function restoreTalk() {
  let keep = false
  try { keep = localStorage.getItem(keepKey) === '1' } catch { /* Storage is optional. */ }
  $('keepTalk').checked = keep
  if (!keep) {
    try { localStorage.removeItem(talkKey) } catch { /* Storage is optional. */ }
    return
  }
  showTalk()
}

// Camille names the phrase she is teaching in guillemets. Those are the lines
// worth keeping from a lesson, so the recap carries them into the next visit.
const quoted = text => [...String(text).matchAll(/«\s*([^»]{2,60}?)\s*»/g)]
  .map(match => match[1].replace(/\s+/g, ' ').trim())

// How the last seven days went, in one line. Calls kept for the history list are
// the same ones counted here, so the two never disagree.
function weekSummary(list, now = Date.now()) {
  const week = Array.isArray(list) ? list.filter(entry =>
    entry && Number(entry.ms) > 0 && now - Number(entry.at || 0) < 7 * 24 * 60 * 60 * 1000) : []
  if (!week.length) return ''
  const minutes = Math.max(1, Math.round(week.reduce((sum, entry) => sum + Number(entry.ms), 0) / 60000))
  const shares = week.map(entry => Number(entry.share)).filter(share => share > 0)
  const average = shares.length
    ? ' · 평균 ' + Math.min(99, Math.max(1, Math.round(shares.reduce((a, b) => a + b, 0) / shares.length))) + '% 말함'
    : ''
  return '이번 주 ' + week.length + '번 · ' + minutes + '분' + average
}

// A lesson from last month is history, not a reminder.
const recapFresh = entry => !!entry && Date.now() - (entry.at || 0) < 7 * 24 * 60 * 60 * 1000

function showRecap(entry, justNow = false) {
  let latest = entry
  if (!latest) {
    try { latest = (JSON.parse(localStorage.getItem(recapKey)) || []).at(-1) } catch { latest = undefined }
  }
  if (!recapFresh(latest)) latest = undefined
  $('recap').hidden = !latest
  let kept = []
  try { kept = JSON.parse(localStorage.getItem(recapKey)) || [] } catch { kept = [] }
  const week = latest ? weekSummary(kept) : ''
  $('week').hidden = !week
  $('week').textContent = week
  $('recapLines').textContent = latest ? recapText(latest, justNow) : ''
  const phrases = latest ? recapPhrases(latest.phrases) : []
  $('recapLabel').hidden = !phrases.length
  $('recapLabel').textContent = phrases.length ? '다시 쓸 표현' : ''
  $('recapPhrases').textContent = phrases.map(phrase => '· ' + quote(phrase)).join('\n')
  // Continuity is opt-in, so offer it where the learner just felt the value.
  $('remember').hidden = !latest || $('keepTalk').checked
  showHistory(!!latest)
}

// Only the last call fits in the one-line recap. The list answers the question
// a returning learner actually has: how often did I practise, and what came up?
function historyLine(entry) {
  const at = new Date(Number(entry?.at) || 0)
  // An entry can arrive without a date; a leading separator would look broken.
  const when = Number.isFinite(at.getTime()) && at.getTime()
    ? (at.getMonth() + 1) + '월 ' + at.getDate() + '일' : ''
  // The list is a record of practice: the level is what a learner tracks.
  // A three-quarter-minute call is not "one minute": show seconds there.
  const ms = Number(entry?.ms || 0)
  const parts = [when, levelNames[entry?.level] || '',
    ms < 60000 ? Math.max(1, Math.round(ms / 1000)) + '초' : Math.max(1, Math.round(ms / 60000)) + '분']
  if (Number(entry?.turns)) parts.push(entry.turns + '번 주고받음')
  // One call says little; five in a row show whether the learner talks more.
  if (Number(entry?.share) > 0) parts.push(entry.share + '% 말함')
  if (Array.isArray(entry?.phrases) && entry.phrases[0]) parts.push(quote(entry.phrases[0]))
  return parts.filter(Boolean).join(' · ')
}

function showHistory(shown) {
  let all = []
  try { all = JSON.parse(localStorage.getItem(recapKey)) || [] } catch { all = [] }
  const kept = (Array.isArray(all) ? all : []).filter(entry => entry && (entry.at || entry.ms || entry.line))
  // The recap line is the newest call, so repeating it here would say it twice —
  // unless that call is too old to show above, in which case it belongs here.
  const earlier = kept.slice(0, shown ? Math.max(0, kept.length - 1) : kept.length).slice(-5)
  $('history').hidden = !earlier.length
  $('historyCount').textContent = earlier.length ? earlier.length + '회' : ''
  $('recapList').textContent = earlier.reverse().map(historyLine).join('\n')
}

function saveRecap(entry) {
  let all = []
  try { all = JSON.parse(localStorage.getItem(recapKey)) || [] } catch { all = [] }
  if (!Array.isArray(all)) all = []
  all.push(entry)
  const kept = all.slice(-5)
  try { localStorage.setItem(recapKey, JSON.stringify(kept)) } catch { /* Storage is optional. */ }
  showRecap(entry, true)
}

// Writing is the weak skill, so it gets its own daily record: counts only,
// never the text, and only while the record switch is on. The 12-week
// judgement needs numbers (how often, how long, which error repeats),
// not a feeling of having studied.
const errorNames = { agreement:'성·수 일치', conjugation:'동사 활용', tense:'시제',
  spelling:'철자', vocabulary:'어휘·관사·전치사', syntax:'어순·누락' }
function writingEntries() {
  let all = []
  try { all = JSON.parse(localStorage.getItem(writingKey)) || [] } catch { all = [] }
  return (Array.isArray(all) ? all : []).filter(entry => entry && entry.at)
}
function showWritingLog() {
  const all = writingEntries()
  if (!all.length) { $('writingLog').textContent = ''; return }
  const day = at => new Date(at).toDateString()
  const today = all.filter(entry => day(entry.at) === day(Date.now()))
  const week = all.filter(entry => Date.now() - entry.at < 7 * 24 * 60 * 60 * 1000)
  const counts = {}
  for (const entry of week) for (const [type, n] of Object.entries(entry.errors || {})) {
    counts[type] = (counts[type] || 0) + n
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  $('writingLog').textContent =
    '오늘 ' + today.length + '번 · ' + today.reduce((sum, e) => sum + (e.words || 0), 0) + '단어' +
    ' / 이번 주 ' + week.length + '번' +
    (top ? ' · 가장 잦은 오류: ' + (errorNames[top[0]] || top[0]) + ' ' + top[1] + '회' : '')
}
function saveWritingLog(result) {
  if (!$('keepTalk').checked) return
  const errors = {}
  for (const item of result.corrections || []) errors[item.type] = (errors[item.type] || 0) + 1
  const all = writingEntries()
  all.push({ at: Date.now(), words: result.words || 0, estimate: result.estimate, errors })
  try { localStorage.setItem(writingKey, JSON.stringify(all.slice(-90))) } catch { /* Storage is optional. */ }
  showWritingLog()
}
function writingWords() {
  const text = $('writingText').value || ''
  return text.trim() ? text.trim().split(/\s+/).length : 0
}
function showWritingCount() {
  $('writingCount').textContent = writingWords() + '단어 · 목표 120~180단어'
}

function restoreGpu() {
  let saved
  try { saved = localStorage.getItem(gpuKey) } catch { return }
  if (saved === '1') $('gpu').checked = true
}

function saveGpu() {
  try { localStorage.setItem(gpuKey, $('gpu').checked ? '1' : '0') } catch { /* Storage is optional. */ }
}

function showGpuStatus() {
  const el = $('gpuStatus')
  const wantsGPU = $('gpu').checked
  if (!wantsGPU || !gpuReady || !gpuWarm || gpuWarm.state === 'idle') {
    el.hidden = true
    el.textContent = ''
    el.removeAttribute('data-state')
    return
  }
  el.hidden = false
  el.setAttribute('data-state', gpuWarm.state)
  if (gpuWarm.state === 'ready') {
    el.textContent = 'GPU 준비 완료 · 바로 시작할 수 있어요.'
  } else if (gpuWarm.state === 'warming') {
    el.textContent = gpuWarm.message ? 'GPU 준비 중 · ' + gpuWarm.message : 'GPU를 미리 준비하고 있어요.'
  } else {
    el.textContent = gpuWarm.message || 'GPU를 미리 준비하지 못했어요. 수업을 시작할 때 다시 시도해요.'
  }
}

function stopGpuPoll() {
  clearTimeout(gpuPoll)
  gpuPoll = null
}

function scheduleGpuPoll(ms) {
  stopGpuPoll()
  if (active || parked || !gpuReady || !$('gpu').checked || document.hidden) return
  gpuPoll = setTimeout(() => { gpuPoll = null; pollGpuStatus() }, ms)
}

function applyGpuStatus(data) {
  if (!data || typeof data.state !== 'string' || active || parked) return
  gpuWarm = data.state === 'idle' ? null : data
  showGpuStatus()
  update()
  if (data.state === 'warming') scheduleGpuPoll(3000)
  else if (data.state === 'ready') {
    const left = data.warmUntil ? data.warmUntil - Date.now() + 1000 : 30000
    scheduleGpuPoll(Math.min(30000, Math.max(3000, left)))
  } else stopGpuPoll()
}

async function pollGpuStatus() {
  if (active || parked || !gpuReady || !$('gpu').checked || document.hidden) return
  try {
    const r = await fetch('/api/gpu/status', { cache: 'no-store' })
    if (!r.ok || active || parked || !$('gpu').checked) return
    applyGpuStatus(await r.json().catch(() => null))
  } catch {
    if (gpuWarm?.state === 'warming') scheduleGpuPoll(5000)
  }
}

async function warmGpu() {
  if (active || parked || !gpuReady || !$('gpu').checked || document.hidden) return
  stopGpuPoll()
  gpuWarm = { state: 'warming', message: 'Colab GPU 준비 요청 중' }
  showGpuStatus()
  update()
  try {
    const r = await fetch('/api/gpu/warm', { method: 'POST', cache: 'no-store' })
    if (active || parked || !$('gpu').checked) return
    const data = await r.json().catch(() => null)
    if (!r.ok) {
      if (data?.state === 'error' || data?.message) {
        return applyGpuStatus({ state: 'error', message: data.message })
      }
      gpuWarm = null
      showGpuStatus()
      update()
      return
    }
    applyGpuStatus(data)
  } catch {
    if (!active && !parked && $('gpu').checked) {
      applyGpuStatus({ state: 'error', message: 'GPU 준비 상태를 확인하지 못했어요.' })
    }
  }
}

function releaseWarmGpu(keepalive = false) {
  stopGpuPoll()
  const hadWarm = gpuWarm && (gpuWarm.state === 'warming' || gpuWarm.state === 'ready')
  gpuWarm = null
  showGpuStatus()
  update()
  if (!hadWarm || active || parked) return
  fetch('/api/gpu/release', { method: 'POST', keepalive, cache: 'no-store' }).catch(() => {})
}

function update() {
  const model = choice()
  const wantsGPU = $('gpu').checked
  // A restored switch may be on after the Google grant expires. Allow only turning it off.
  if (!gpuReady) {
    $('gpu').disabled = !wantsGPU
    $('gpuNote').textContent = ($('link').hidden ? 'Colab을 사용할 수 없어요.' : '정밀 립싱크는 Colab Pro와 Google 연결이 필요해요.') +
      (wantsGPU ? ' 기본 수업을 시작하려면 정밀 립싱크를 꺼 주세요.' : '')
  }
  showGpuStatus()
  $('credits').hidden = !wantsGPU || !gpuReady
  $('gpuNote').hidden = !wantsGPU && !$('gpu').disabled
  $('finishSaved').hidden = !parked?.unavailable
  $('begin').disabled = !!parked?.unavailable || !model || model.disabled ||
    (wantsGPU && (!gpuReady || $('gpu').disabled || !$('balance').checked))
  $('check').disabled = $('begin').disabled || !$('sample').files?.[0]
  $('check').textContent = (model?.value === 'openai' ? 'GPT-Live-1.2' : 'Gemini 4 Live') +
    (wantsGPU ? ' + GPU' : '') + ' 점검 시작 (유료)'
  $('begin').textContent = !wantsGPU ? '수업 시작'
    : gpuWarm?.state === 'ready' ? 'GPU 준비 완료 · 수업 시작'
    : gpuWarm?.state === 'warming' ? 'GPU 준비 중 · 수업 시작'
    : 'GPU 켜고 수업 시작'
  $('cost').textContent = (model?.value === 'openai'
    ? 'GPT-Live-1.2로 실시간 음성·화상 수업해요. 음성 분당 $0.05, 카메라·화면 공유 중 분당 $0.07, 대기 분당 $0.02이며 하루 30분 상한이 적용돼요. 필요할 때만 백엔드 모델과 검색이 쓰여요.'
    : 'Gemini 4 Live로 수업해요. 음성·영상과 검색은 사용량에 따라 과금돼요.') + (wantsGPU
      ? ' 다른 앱으로 전환해도 GPU 준비와 단위 사용은 계속돼요. 10분 안에 돌아오면 같은 수업에 다시 연결돼요.'
      : ' 화면을 벗어나면 통화가 끝나요.')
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
    $('settings').hidden = $('preview').hidden = $('diagnostics').hidden = false
    $('writingCheck').disabled = options.writing !== true
    if (options.usage) {
      $('usageLine').textContent = '오늘 API 수업 ' +
        Math.floor(options.usage.voiceSeconds / 60) + '/' + Math.round(options.usage.capSeconds / 60) +
        '분 · 쓰기 교정 ' + options.usage.writing + '/' + options.usage.writingMax + '회'
    }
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
    gpuReady = options.colab === true && options.linked === true
    $('gpu').disabled = !gpuReady
    $('gpuNote').textContent = (options.renewable ? '' : '장시간 사용하려면 아래에서 Google 연결을 갱신하세요. ') +
      'Colab Pro 컴퓨팅 단위를 쓰고, 미리 켠 GPU는 10분 안에 시작하지 않거나 15분 넘게 조용하면 스스로 반납해요.'
    try {
      const saved = JSON.parse(sessionStorage.getItem(roomKey))
      if (['openai','gemini'].includes(saved?.provider) && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(saved.room)) {
        parked = {provider:saved.provider, room:saved.room, silent:true, unavailable:options[saved.provider] !== true}
      }
    } catch { /* Tab storage is optional. */ }
    update()
    if (parked?.unavailable) {
      const name = parked.provider === 'openai' ? 'OpenAI' : 'Gemini'
      return status('이전 수업의 ' + name + ' API 키가 없어요. 키 설정 후 새로고침하거나 이전 수업을 종료하세요.')
    }
    status(choice() ? '' : '연결된 대화 모델이 없어요.')
    resume()
    if (!active && !parked && gpuReady && $('gpu').checked && !document.hidden) warmGpu()
  } catch {
    status('설정을 불러오지 못했어요. 로그인 상태를 확인하고 새로고침하세요.')
  }
}
$('setup').onchange = update
$('gpu').onchange = () => {
  saveGpu()
  update()
  if ($('gpu').checked && gpuReady && !active && !parked) warmGpu()
  else if (!$('gpu').checked && !active && !parked) releaseWarmGpu()
}
$('sample').onchange = () => {
  clearCheckResult()
  update()
}
restoreLevel()
restoreSpeed()
restoreTalk()
restoreCaptions()
restoreGpu()
showRecap()
$('keepTalk').onchange = () => {
  const keep = $('keepTalk').checked
  try {
    if (keep) localStorage.setItem(keepKey, '1')
    else {
      localStorage.setItem(keepKey, '0')
      localStorage.removeItem(talkKey)
      localStorage.removeItem(writingKey)
    }
  } catch { /* Storage is optional. */ }
  if (keep) showTalk()
  else { $('lastTalk').textContent = ''; showWritingLog() }
  $('remember').hidden = keep || $('recap').hidden
}
$('remember').onclick = () => {
  $('keepTalk').checked = true
  $('keepTalk').onchange()
}
showWritingLog()
showWritingCount()
$('writingText').oninput = showWritingCount
$('writingCheck').onclick = async () => {
  const button = $('writingCheck')
  if (button.disabled) return
  const text = ($('writingText').value || '').trim()
  if (text.length < 20) {
    $('writingResult').textContent = '교정할 글이 너무 짧아요. 최소 두세 문장은 써 주세요.'
    return
  }
  button.disabled = true
  button.textContent = '교정 중…'
  try {
    const response = await fetch('/api/writing', {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, topic: $('writingTopic').value || '', level: level() }),
    })
    const result = await response.json().catch(() => null)
    if (!response.ok || !result) {
      $('writingResult').textContent = result?.error === 'writing_quota'
        ? 'OpenAI API 잔액 또는 할당량을 확인하세요.'
        : result?.error === 'daily_cap'
          ? '오늘 쓰기 교정 상한을 다 썼어요. 내일 다시 해 주세요.'
          : '교정을 받지 못했어요. 잠시 뒤 다시 시도해 주세요.'
      return
    }
    const lines = ['현재 수준 추정: ' + String(result.estimate || '').toUpperCase() +
      ' · ' + result.words + '단어 · 오류 ' + result.corrections.length + '개', '']
    for (const item of result.corrections) {
      lines.push('· [' + (errorNames[item.type] || item.type) + '] ' +
        item.original + ' → ' + item.corrected)
      lines.push('  ' + item.note)
    }
    if (!result.corrections.length) lines.push('· 고칠 오류가 없어요.')
    lines.push('', '고친 글:', result.correctedText, '',
      '다음에 고칠 한 가지: ' + result.nextFocus, '',
      '틀린 문장만 다시 써 보세요. 그게 오늘 쓰기의 마무리예요.')
    $('writingResult').textContent = lines.join('\n')
    saveWritingLog(result)
  } catch {
    $('writingResult').textContent = '교정을 받지 못했어요. 연결을 확인하고 다시 시도해 주세요.'
  } finally {
    button.disabled = false
    button.textContent = '교정받기 (유료)'
  }
}
loadOptions()

const connections = {
  'lesson.start':'수업 시작', 'lesson.allocating':'GPU 할당 요청', 'lesson.allocated':'GPU 할당 완료',
  'lesson.gpu_warm_start':'GPU 미리 켜기 시작', 'lesson.gpu_warm':'GPU 대기 유지',
  'lesson.gpu_reused':'준비된 GPU 바로 사용', 'lesson.gpu_joined':'준비 중인 GPU 이어받기',
  'lesson.gpu_warm_expired':'미사용 GPU 자동 반납', 'lesson.gpu_lost':'GPU 연결 끊김',
  'lesson.gpu_fallback':'GPU 새로 할당',
  'lesson.gpu_ready':'얼굴 준비 완료', 'lesson.gpu_error':'GPU 준비 실패', 'lesson.voice_ready':'음성 연결 완료',
  'lesson.webrtc_sdp':'WebRTC 연결 수락', 'lesson.webrtc_fallback':'음성 전용 모드로 전환',
  'lesson.voice_lost':'음성 연결 끊김', 'lesson.detach':'재연결 대기', 'lesson.resume':'수업 재연결',
  'lesson.finish':'수업 종료', 'lesson.expired':'복귀 시간 만료', 'lesson.alarm':'예약 점검',
  'lesson.release':'GPU 반납 확인 중', 'lesson.released':'GPU 반납 확인', 'lesson.release_retry':'반납 재확인 예약',
  'lesson.release_unverified':'GPU 반납 확인 실패', 'lesson.lease_blocked':'이전 GPU 기록으로 할당 보류'
}
const phases = {gpu:'GPU 할당 중', renderer:'얼굴 준비 중', voice:'음성 연결 중', ready:'수업 연결됨'}
$('diagnostics').ontoggle = $('refreshStatus').onclick = async () => {
  const button = $('refreshStatus')
  if (!$('diagnostics').open) clearCheckResult()
  if (!$('diagnostics').open || $('diagnostics').hidden || button.disabled) return
  const summary = $('connectionState')
  button.disabled = true
  summary.textContent = '연결 상태 확인 중'
  $('connectionEvents').textContent = ''
  try {
    const response = await fetch('/api/diagnostics', {cache:'no-store'})
    if (!response.ok) throw Error()
    const {busy, phase, returnBy, alarm, hasLease, recent} = await response.json()
    const time = at => new Date(at).toLocaleTimeString('ko-KR', {hour12:false})
    const state = [returnBy && phase === 'ready' ? '재연결 대기' : phases[phase] || (busy ? '수업 처리 중' : '진행 중인 수업 없음')]
    if (returnBy) {
      const seconds = Math.ceil((returnBy - Date.now()) / 1000)
      state.push(seconds > 0 ? time(returnBy) + '까지 복귀 가능 (' + seconds + '초 남음)' : '복귀 시간 만료')
    }
    if (hasLease && !phase) state.push(busy || alarm ? 'GPU 반납 확인 중' : 'Colab에서 GPU 반납 확인 필요')
    if (alarm && alarm !== returnBy) state.push('다음 점검 ' + time(alarm))
    if (active?.timedFrames) {
      state.push(`이번 연결에서 입 모양이 ${maxFrameLag * 1000}ms 넘게 늦은 수신 프레임 ${active.lateFrames}/${active.timedFrames}`)
    }
    state.push(time(Date.now()) + ' 기준')
    summary.textContent = state.join(' · ')
    $('connectionEvents').textContent = recent.filter(({event}) => Object.hasOwn(connections, event))
      .map(({at,event}) => new Date(at).toLocaleDateString('ko-KR', {month:'numeric', day:'numeric'}) +
        ' ' + time(at) + ' · ' + connections[event]).join('\n') || '아직 연결 기록이 없어요.'
  } catch {
    summary.textContent = '진단을 불러오지 못했어요. 로그인과 네트워크를 확인해 주세요.'
  } finally {
    button.disabled = false
  }
}

$('preview').ontoggle = () => {
  if (!$('preview').open) preview = null
  else $('screen').scrollIntoView({block:'nearest'})
}
$('gestures').onclick = ({target}) => {
  if (active || parked || $('preview').hidden || target.tagName !== 'BUTTON') return
  if (!scene) return $('previewNote').textContent = '3D 화면이 준비되지 않았어요. WebGL을 확인해 주세요.'
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    return $('previewNote').textContent = '기기의 동작 줄이기 설정으로 애니메이션을 멈췄어요.'
  }
  const {expression='neutral', gesture='none'} = target.dataset
  preview = {expression, gesture, at:performance.now()}
  $('previewNote').textContent = target.textContent + ' · 기기에서만 재생해요. 미리 보기를 접으면 수업 설정으로 돌아가요.'
}

function disconnect(s, type) {
  cameraOff(s)
  closeWebRTC(s, true)
  active = null
  clearInterval(s.timer)
  clearTimeout(s.wait)
  s.wake?.release().catch(() => {})
  $('cut').hidden = true
  if (s.mic) s.mic.port.onmessage = null
  micMeter(null)
  s.stream?.getTracks().forEach(track => track.stop())
  s.rate = s.thinking = s.remoteSpeaking = false
  interrupt(s)
  s.ctx?.close()
  const ws = s.ws
  if (ws && ws.readyState === WebSocket.CONNECTING && s.room) {
    // Preserve the original allocation if the user switches apps during the handshake.
    ws.onopen = () => {
      send(s, type === 'detach' && (active || parked)?.room === s.room ? 'detach' : 'stop')
      ws.close()
    }
  } else if (ws) {
    send(s, type)
    ws.close()
  }
}

function stop(message, replaced = false) {
  const s = active || parked
  if (!s) return
  if (s.check) {
    const q = s.check
    q.clip?.stop()
    clearVideo(s)
    clearInterval(q.timer)
    q.pcm = q.image = null
    const lines = [message]
    if (q.lastVoice != null) {
      const expressions = [...q.expressions].map(([name, at]) => {
        if (!q.first) return name
        const ms = Math.round(at - q.first.arrival)
        const when = ms === 0 ? '동시' : Math.abs(ms) + 'ms ' + (ms < 0 ? '전' : '후')
        return name + ' (첫 답변 음성 수신 ' + when + ')'
      })
      lines.push('수준 · ' + (levelNames[s.stage] || 'A1–A2'),
        s.provider === 'openai' ? 'GPT-Live-1.2 · 음성 전용' : 'Gemini 4 Live · 보낸 도형 ' + q.shape,
        '답변 자막 · ' + ($('tutor').textContent || '없음'), '동작 신호 · ' + ([...q.gestures].join(', ') || '없음'),
        '표정 신호 · ' + (expressions.join(', ') || '없음'),
        '재생 완료 분량 ' + q.played.toFixed(2) + '초')
      if (q.first) {
        const {arrival, scheduled, drift} = q.first
        lines.push(`마지막 음성 감지 → 첫 답변 음성 수신 ${Math.round(arrival - q.lastVoice)}ms` +
          ` · 재생 시작 예상 ${Math.round(scheduled - q.lastVoice)}ms (스피커 출력 지연 제외)`)
        if (q.end != null) {
          const order = arrival < q.end ? '전' : '후'
          lines.push(`${Math.round(q.end - q.lastVoice)}ms 후 입력 종료 신호 전송 · 전송 ${Math.round(Math.abs(arrival - q.end))}ms ${order} 수신` +
            ` · 재생 대기 ${Math.round(scheduled - arrival)}ms`)
        }
        if (Math.abs(drift) >= 40) lines.push(`오디오 시계 ${Math.abs(drift)}ms ${drift > 0 ? '느림' : '빠름'}`)
      } else if (q.played) lines.push('답변 음성을 감지하지 못해 지연 시간을 표시하지 않았어요.')
      if (q.gpu) {
        const f = q.frames
        lines.push('GPU 입 모양 · 3D에 그린 고유 프레임 ' + f.rendered + ' · 시각 확인된 수신 ' +
          s.timedFrames + ' · 120ms 초과 지연 ' + s.lateFrames + (s.gpu ? '' : ' · 기본 모드 전환'),
          `대기 중 만료 ${f.expired} · 최신 동작으로 병합 ${f.merged} · 렌더 미표시 ${f.skipped} · 대기 중 종료 ${f.ended}`,
          `고유 프레임 중 보조 렌더 ${f.recovered} · 재생 중 최대 화면 갱신 요청 간격 ${Math.round(f.gap * 1000)}ms`)
      }
    }
    if (!document.hidden) {
      $('qualityResult').textContent = lines.join('\n')
      $('diagnostics').open = true
    }
  }
  clearTimeout(s.retry)
  parked = null
  if (!s.check && s.started) {
    const clean = text => (text || '').replace(/\s+/g, ' ').trim().slice(0, 140)
    saveRecap({ at: Date.now(), ms: performance.now() - s.started, turns: s.turns || 0,
      share: talkShare(s.talkMe, s.talkHer),
      level: s.stage, line: clean($('tutor').textContent), said: clean(s.said),
      phrases: (s.phrases || []).map(clean) })
    note(s, 'user', $('user').textContent)
    note(s, 'tutor', $('tutor').textContent)
    saveTalk(s)
  }
  const offline = s.ws?.readyState !== WebSocket.OPEN
  const hadReady = !!s.rate
  if (active) disconnect(s, 'stop')
  if (s.room) {
    try { sessionStorage.removeItem(roomKey) } catch {}
    if (offline && !replaced) fetch('/api/live/stop?room=' + s.room, {method:'POST', keepalive:true})
      .then(r => { if (!r.ok && r.status !== 410) throw Error() })
      .catch(() => {
        if (!active && !parked) status('종료를 확인하지 못했어요. Colab에서 활성 세션을 확인해 주세요.')
      })
  }
  $('lessonMode').hidden = true
  $('sources').hidden = true
  $('sources').textContent = ''
  // Hiding a focused subtree drops focus to <body>. Note where it was first,
  // then return it to the button the lesson started from, unless the learner
  // has since moved somewhere else on the page.
  const at = document.activeElement
  const inside = !at || at === document.body || $('practice').contains(at)
  $('practice').hidden = true
  $('setup').hidden = $('privacy').hidden = false
  if (inside && !document.hidden) $('begin').focus({ preventScroll: true })
  tab('')
  $('balance').checked = false
  const keptWarm = s.gpu && !replaced && !offline && hadReady
  if (keptWarm) {
    gpuWarm = { state: 'ready', message: 'GPU 준비 완료' }
    scheduleGpuPoll(3000)
  } else {
    gpuWarm = null
    stopGpuPoll()
  }
  update()
  clock(0)
  status(message)
  if (s.check && !document.hidden) {
    const result = $('checkReply').hidden ? $('qualityResult') : $('checkReply')
    result.scrollIntoView?.({block:'nearest'})
  }
}

// The Worker refuses an upgrade with JSON (link_colab, provider_unavailable,
// not_found) that a WebSocket cannot read. Ask the options endpoint what this
// account can do, then say it plainly instead of waiting for a reconnection.
async function refused(s) {
  let options
  try { options = await (await fetch('/api/options', {cache:'no-store'})).json() } catch { options = undefined }
  if (active !== s) return
  if (options?.colab && options.linked === false)
    return stop('Google 계정을 연결하면 GPU 립싱크로 시작할 수 있어요. 설정에서 연결해 주세요.')
  if (options && options.gemini === false && options.openai === false)
    return stop('음성 모델이 설정되지 않았어요. 관리자에게 알려 주세요.')
  stop('수업을 시작하지 못했어요. 잠시 뒤 다시 시도해 주세요.')
}

function detach(retry = false) {
  const s = active
  if (!s) return
  if (!s.room) return stop(retry ? '연결이 종료됐어요. 계정과 네트워크를 확인해 주세요.' : '화면을 벗어나 통화를 종료했어요.')
  const {provider, room, silent, started, mode} = s
  parked = {provider, room, silent, started, mode, said: s.said, phrases: s.phrases, attempts: retry ? s.attempts : 0, since: s.since}
  disconnect(s, 'detach')
  $('avatarStatus').hidden = true
  tab('Camille · 다시 연결 중')
  if (!retry || document.hidden) return
  if (s.attempts < 3) {
    status('연결이 끊겨 같은 수업에 다시 연결하고 있어요.')
    parked.retry = setTimeout(resume, 1000 * 2 ** s.attempts)
  } else {
    // Three fast passes cover a short outage. Past that the room is still held,
    // so keep trying once a minute instead of dead-ending on a button the
    // learner has to notice, and leave the button as an immediate retry. The
    // server drops the room after ten minutes and answers a late resume with
    // 410, which the socket cannot report, so the window is counted here.
    if (s.since && Date.now() - s.since >= 600000) return stop('수업이 만료됐어요. 새로 시작해 주세요.')
    parked.since ||= Date.now()
    status('연결이 계속 끊겨요. 1분마다 다시 시도하고, 10분이 지나면 GPU를 반납해요.')
    parked.retry = setTimeout(resume, 60000)
    $('talk').textContent = '다시 연결'
    $('talk').disabled = false
  }
}

function resume() {
  if (!parked || parked.unavailable || document.hidden) return
  const saved = parked
  parked = null
  clearTimeout(saved.retry)
  start(saved)
}

function leave() {
  detach()
  $('sample').value = ''
  clearCheckResult()
  $('check').disabled = true
}
window.addEventListener('pagehide', () => {
  leave()
  if (!active && !parked) releaseWarmGpu(true)
})
window.addEventListener('pageshow', event => {
  resume()
  if (event?.persisted && !active && !parked && gpuReady && $('gpu').checked && !document.hidden) warmGpu()
})
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopGpuPoll()
    leave()
  } else {
    resume()
    if (!active && !parked && gpuReady && $('gpu').checked &&
        gpuWarm && (gpuWarm.state === 'warming' || gpuWarm.state === 'ready')) pollGpuStatus()
  }
})
$('finishSaved').onclick = $('finish').onclick = () => stop(active?.check ? '점검을 중지했어요.' : '연습을 마쳤어요.')
$('logout').onclick = () => {
  stop('연습을 마쳤어요.')
  releaseWarmGpu(true)
}

function clock(seconds) {
  const mm = String(Math.floor(seconds / 60)).padStart(2, '0')
  $('clock').textContent = mm + ':' + String(seconds % 60).padStart(2, '0')
}

function isSpeaking(s) {
  return Boolean(s && (s.sources.size > 0 || s.remoteSpeaking))
}

function canDisplayMedia() {
  return typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
}

const OAI_GREETING = 'The lesson just opened. Greet the learner in one short French sentence and invite them to answer.'
const OAI_INVITATION = 'The learner has been quiet. Invite them to keep going in one short sentence.'
const OAI_EXPRESSIONS = ['neutral', 'smile', 'amused', 'sympathetic', 'surprised', 'curious', 'nod']
const OAI_GESTURES = ['none', 'wave', 'one', 'two', 'three', 'open_palm', 'thumbs_up']
const OAI_QUIET_BYTES = 1200 * 32 // 1.2 seconds at 16 kHz PCM16

function oaiAvatarCue(args) {
  if (args && typeof args === 'object' && !Array.isArray(args) && Object.keys(args).length === 2 &&
      OAI_EXPRESSIONS.includes(args.expression) && OAI_GESTURES.includes(args.gesture)) {
    return { type: 'cue', expression: args.expression, gesture: args.gesture }
  }
}

function oaiLinksFor(items) {
  const citations = items.filter(x => x?.type === 'message').flatMap(x => x.content || [])
    .flatMap(part => part?.annotations || []).filter(a => a?.type === 'url_citation')
  const sources = items.filter(x => x?.type === 'web_search_call').flatMap(x => x.action?.sources || [])
  const links = []
  for (const source of [...citations, ...sources]) {
    let url
    try { url = new URL(source.url) } catch { continue }
    if (url.protocol !== 'https:' || url.username || url.password || links.some(x => x.url === url.href)) continue
    links.push({ title: String(source.title || url.hostname).slice(0, 180), url: url.href })
    if (links.length === 5) break
  }
  return links
}

function b64FromBytes(bytes) {
  let out = ''
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i])
  return btoa(out)
}

function createWebRTCState() {
  return {
    token: '',
    sessionId: '',
    pc: null,
    dc: null,
    audioSender: null,
    videoTx: null,
    videoSender: null,
    sink: null,
    remoteSource: null,
    delay: null,
    tap: null,
    closing: false,
    renewing: false,
    lastRenewal: -Infinity,
    suppressed: false,
    suppressTimer: null,
    quietTimer: null,
    drainTimer: null,
    capTimer: null,
    heard: '',
    said: '',
    tutorChars: 0,
    seenCalls: new Set(),
    tapPacket: 0,
    tapBatch: [],
    tapBatchId: 0,
    tapReset: true,
    tapQuietBytes: 0,
  }
}

function dcSend(s, event) {
  const dc = s?.webrtc?.dc
  if (!dc || dc.readyState !== 'open') return false
  try {
    dc.send(JSON.stringify(event))
    return true
  } catch {
    return false
  }
}

function flushWebRTCLipsync(s) {
  const w = s?.webrtc
  if (!w || !w.tapBatch.length) return
  if (!s.gpu || s.ws?.readyState !== WebSocket.OPEN) {
    w.tapBatch.length = 0
    return
  }
  const total = w.tapBatch.reduce((sum, part) => sum + part.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of w.tapBatch) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  w.tapBatch.length = 0
  send(s, 'lipsync', { id: w.tapBatchId, data: b64FromBytes(merged), reset: !!w.tapReset })
  w.tapReset = false
}

function finishWebRTCTurn(s, withReply = true) {
  const w = s?.webrtc
  if (!w) return
  clearTimeout(w.quietTimer)
  w.quietTimer = null
  flushWebRTCLipsync(s)
  const activeTurn = s.remoteSpeaking || !!w.said
  s.remoteSpeaking = false
  w.tapQuietBytes = 0
  w.tutorChars = 0
  const user = w.heard.replace(/\s+/g, ' ').trim()
  const assistant = withReply ? w.said.replace(/\s+/g, ' ').trim() : ''
  w.heard = w.said = ''
  if (user || assistant) send(s, 'turn', { user, assistant })
  if (activeTurn) receive(s, { type: 'end' })
}

function closeWebRTC(s, sendClose = true) {
  const w = s?.webrtc
  if (!w) return
  w.closing = true
  clearTimeout(w.suppressTimer)
  clearTimeout(w.quietTimer)
  clearTimeout(w.drainTimer)
  clearTimeout(w.capTimer)
  w.tapBatch.length = 0
  if (sendClose) dcSend(s, { type: 'session.close' })
  if (w.tap) {
    w.tap.port.onmessage = null
    try { w.tap.port.postMessage('cancel') } catch {}
    try { w.tap.disconnect() } catch {}
    w.tap = null
  }
  if (w.remoteSource) {
    try { w.remoteSource.disconnect() } catch {}
    w.remoteSource = null
  }
  if (w.delay) {
    try { w.delay.disconnect() } catch {}
    w.delay = null
  }
  if (w.sink) {
    try { w.sink.pause?.() } catch {}
    try { w.sink.srcObject = null } catch {}
    w.sink = null
  }
  const dc = w.dc, pc = w.pc
  w.dc = w.pc = w.audioSender = w.videoTx = w.videoSender = null
  if (dc) {
    dc.onmessage = dc.onerror = dc.onclose = null
    try { dc.close() } catch {}
  }
  if (pc) {
    pc.ontrack = pc.onconnectionstatechange = pc.oniceconnectionstatechange = null
    try { pc.close() } catch {}
  }
}

function fallbackFromWebRTC(s) {
  if (active !== s || !s.webrtc || s.rate) return
  closeWebRTC(s, false)
  s.webrtc = null
  s.remoteSpeaking = false
  if (s.ws?.readyState === WebSocket.OPEN) {
    status('WebRTC 연결에 실패해 음성 전용 모드로 전환했어요.')
    updateCameraNote(s)
    controls(s)
    send(s, 'fallback_ws')
  } else {
    stop('음성 연결을 준비하지 못했어요. 네트워크를 확인하고 다시 시도해 주세요.')
  }
}

function waitForIceGathering(pc, timeoutMs = 2000) {
  if (!pc || pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise(resolve => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      pc.removeEventListener?.('icegatheringstatechange', onState)
      resolve()
    }
    const onState = () => { if (pc.iceGatheringState === 'complete') done() }
    const timer = setTimeout(done, timeoutMs)
    pc.addEventListener?.('icegatheringstatechange', onState)
  })
}

async function attachRemoteAudio(s, stream) {
  const w = s?.webrtc
  if (active !== s || !w || !s.ctx) return
  if (w.tap) {
    w.tap.port.onmessage = null
    try { w.tap.disconnect() } catch {}
    w.tap = null
  }
  if (w.remoteSource) {
    try { w.remoteSource.disconnect() } catch {}
  }
  if (w.delay) {
    try { w.delay.disconnect() } catch {}
  }
  if (typeof document.createElement === 'function') {
    const sink = document.createElement('audio')
    if (sink) {
      sink.autoplay = true
      sink.muted = true
      sink.playsInline = true
      sink.srcObject = stream
      sink.play?.().catch(() => {})
      w.sink = sink
    }
  }
  const remoteSource = s.ctx.createMediaStreamSource(stream)
  w.remoteSource = remoteSource
  if (typeof s.ctx.createDelay === 'function') {
    const delay = s.ctx.createDelay(1)
    delay.delayTime.value = s.gpu ? .22 : 0
    w.delay = delay
    remoteSource.connect(delay)
    delay.connect(s.meter)
  } else {
    remoteSource.connect(s.meter)
  }
  try {
    await ensureWorklet(s)
    if (active !== s || s.webrtc !== w) return
    const tap = new AudioWorkletNode(s.ctx, 'mic', { channelCount: 1, channelCountMode: 'explicit' })
    tap.port.onmessage = ({ data }) => tapPacket(s, data)
    remoteSource.connect(tap)
    tap.connect(s.ctx.destination)
    tap.port.postMessage('start')
    w.tap = tap
  } catch {
    // Without the AudioWorklet tap, playback and basic Analyser lipsync still work.
  }
}

function tapPacket(s, data) {
  const w = s?.webrtc
  if (active !== s || !w || !s.rate || !data?.byteLength || data.byteLength % 2) return
  const samples = new Int16Array(data)
  let voiced = false
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]) > 140) { voiced = true; break }
  }
  if (w.suppressed) {
    if (voiced) {
      w.tapQuietBytes = 0
      clearTimeout(w.suppressTimer)
      w.suppressTimer = setTimeout(() => { if (s.webrtc === w) w.suppressed = false }, 600)
    } else {
      w.tapQuietBytes += data.byteLength
      if (w.tapQuietBytes >= 16000) {
        w.suppressed = false
        w.tapQuietBytes = 0
        clearTimeout(w.suppressTimer)
      }
    }
    return
  }
  if (voiced) {
    s.greeted = true
    if (s.notice) {
      s.notice = false
      $('avatarStatus').hidden = !s.gpu
      $('avatarStatus').textContent = s.gpu ? 'Camille · GPU 립싱크 연결됨' : ''
    }
    if (!s.remoteSpeaking) {
      s.remoteSpeaking = true
      s.turn = true
      s.chunks.length = 0
      w.tapReset = true
      w.tapQuietBytes = 0
      controls(s)
      const motion = scene && !matchMedia('(prefers-reduced-motion: reduce)').matches
      const lead = w.delay?.delayTime?.value ?? (s.gpu ? .22 : 0)
      if (s.gpu || motion) watchVideo(s, s.ctx.currentTime + lead, motion)
    }
    w.tapQuietBytes = 0
    s.talkHer += 40
    if (s.chunks.length < 750) {
      const buf = s.ctx.createBuffer(1, samples.length, 16000)
      const channel = buf.getChannelData(0)
      for (let i = 0; i < samples.length; i++) channel[i] = samples[i] / 32768
      s.chunks.push(buf)
    }
    clearTimeout(w.quietTimer)
    w.quietTimer = setTimeout(() => finishWebRTCTurn(s), 1400)
  } else {
    if (!s.remoteSpeaking) return
    w.tapQuietBytes += data.byteLength
    if (w.tapQuietBytes >= OAI_QUIET_BYTES) {
      finishWebRTCTurn(s)
      return
    }
  }
  if (s.gpu && s.remoteSpeaking) {
    const lead = w.delay?.delayTime?.value ?? .22
    const chunkStart = Math.max(s.ctx.currentTime, s.ctx.currentTime + lead - .04)
    w.tapBatch.push(new Uint8Array(data))
    if (w.tapBatch.length === 1) {
      w.tapBatchId = ++w.tapPacket
      s.anchors.set(w.tapBatchId, chunkStart)
    }
    if (w.tapBatch.length >= 2) flushWebRTCLipsync(s)
  }
}

function handleOaiFunctionCall(s, item) {
  const w = s?.webrtc
  if (!w || item?.type !== 'function_call') return
  const { call_id, name, arguments: raw } = item
  if (typeof call_id !== 'string' || !call_id.trim() || w.seenCalls.has(call_id)) return
  if (w.seenCalls.size >= 128) w.seenCalls.clear()
  w.seenCalls.add(call_id)
  let cue
  if (name === 'avatar_cue' && typeof raw === 'string') {
    try {
      cue = oaiAvatarCue(JSON.parse(raw))
    } catch { /* Invalid JSON arguments are rejected below. */ }
  }
  if (cue && !w.suppressed) receive(s, cue)
  dcSend(s, {
    type: 'response.item.create',
    item: {
      type: 'function_call_output',
      call_id,
      output: JSON.stringify(cue ? { result: 'ok' } : { error: 'Unsupported function or invalid arguments' }),
    },
  })
  dcSend(s, { type: 'response.create' })
}

function handleOaiEvent(s, event) {
  const w = s?.webrtc
  if (!w || !event || typeof event !== 'object') return
  if (event.type === 'session.closed') {
    clearTimeout(w.drainTimer)
    send(s, 'webrtc_closed')
    if (!w.closing && s.rate && !event.error && event.reason === 'expired' &&
        Date.now() - w.lastRenewal >= 30000) {
      w.lastRenewal = Date.now()
      w.renewing = true
      finishWebRTCTurn(s, true)
      const token = w.token
      closeWebRTC(s, false)
      s.webrtc = createWebRTCState()
      s.webrtc.lastRenewal = Date.now()
      s.webrtc.renewing = true
      void openWebRTC(s, { token, gpu: s.gpu })
      return
    }
    if (!w.closing) stop('음성 세션이 종료됐어요.')
    return
  }
  if (w.closing) return
  if (event.error?.code === 'credit_balance_exhausted') {
    return stop('OpenAI API 잔액이 부족해요. Gemini Live를 선택하거나 OpenAI 결제 설정을 확인하세요.')
  }
  if (event.type === 'error' || event.error) {
    return stop('음성 모델 요청이 거절됐어요.')
  }
  if (event.type === 'session.started') {
    if (!s.rate) {
      clearTimeout(s.wait)
      s.rate = 16000
      if (s.attempts) s.resumedUntil = performance.now() + 1200
      s.attempts = s.since = 0
      s.started ??= performance.now()
      s.timer = setInterval(() => clock(Math.floor((performance.now() - s.started) / 1000)), 1000)
      if (s.gpu) $('avatarStatus').textContent = 'Camille · GPU 립싱크 연결됨'
      s.notice = false
      send(s, 'webrtc_started')
      tab('Camille · 수업 중')
      audioReady(s)
      updateCameraNote(s)
      controls(s)
    } else if (w.renewing) {
      w.renewing = false
      receive(s, { type: 'status', message: 'GPT 음성을 다시 연결했어요. 최근 대화를 이어갈 수 있어요.' })
    }
    return
  }
  if (!s.rate) return
  if (event.type === 'session.input_transcript.delta') {
    if (typeof event.delta !== 'string' || !event.delta) return
    w.suppressed = false
    clearTimeout(w.suppressTimer)
    if (w.heard.length < 6000) w.heard += event.delta
    receive(s, { type: 'caption', role: 'user', text: event.delta })
    return
  }
  if (event.type === 'session.output_transcript.delta') {
    if (w.suppressed || typeof event.delta !== 'string' || !event.delta) return
    w.tutorChars += event.delta.length
    if (w.tutorChars > 6000) return stop('음성 자막 길이가 한도를 넘었어요.')
    w.said += event.delta
    receive(s, { type: 'caption', role: 'tutor', text: event.delta })
    return
  }
  if (event.type === 'response.event') {
    const inner = event.event
    if (!inner || typeof inner !== 'object') return
    if (inner.type === 'response.output_item.done' && inner.item) {
      handleOaiFunctionCall(s, inner.item)
      const links = oaiLinksFor([inner.item])
      if (links.length && !w.suppressed) receive(s, { type: 'sources', links })
      return
    }
    if (inner.type === 'response.completed' && Array.isArray(inner.response?.output)) {
      for (const item of inner.response.output) handleOaiFunctionCall(s, item)
      const links = oaiLinksFor(inner.response.output)
      if (links.length && !w.suppressed) receive(s, { type: 'sources', links })
    }
  }
}

async function openWebRTC(s, init) {
  const w = s?.webrtc
  if (active !== s || !w) return
  w.token = init.token || w.token
  w.closing = false
  if (init.gpu === false) s.gpu = false
  try {
    const pc = new RTCPeerConnection()
    w.pc = pc
    const audioTx = pc.addTransceiver(s.track || 'audio', { direction: 'sendrecv' })
    w.audioSender = audioTx.sender
    // Pre-allocate a sendonly video transceiver with H.264 preference so camera
    // and screen share attach later via replaceTrack() without renegotiation.
    const videoTx = pc.addTransceiver('video', { direction: 'sendonly' })
    if (typeof videoTx.setCodecPreferences === 'function' &&
        typeof globalThis.RTCRtpSender?.getCapabilities === 'function') {
      try {
        const caps = RTCRtpSender.getCapabilities('video')
        if (caps?.codecs?.length) {
          const h264 = caps.codecs.filter(c => /\/h264$/i.test(c.mimeType))
          const rest = caps.codecs.filter(c => !/\/h264$/i.test(c.mimeType))
          if (h264.length) videoTx.setCodecPreferences([...h264, ...rest])
        }
      } catch { /* Codec preference is optional. */ }
    }
    w.videoTx = videoTx
    w.videoSender = videoTx.sender
    const dc = pc.createDataChannel('oai-events')
    w.dc = dc
    dc.onmessage = ({ data }) => {
      if (active !== s || s.webrtc?.dc !== dc) return
      let event
      try { event = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data)) }
      catch { return }
      handleOaiEvent(s, event)
    }
    dc.onerror = () => {
      if (active !== s || s.webrtc?.dc !== dc || w.closing) return
      if (!s.rate) fallbackFromWebRTC(s)
      else detach(true)
    }
    dc.onclose = () => {
      if (active !== s || s.webrtc?.dc !== dc || w.closing) return
      if (!s.rate) fallbackFromWebRTC(s)
      else if (!w.renewing) detach(true)
    }
    pc.ontrack = event => {
      if (active !== s || s.webrtc?.pc !== pc) return
      if (event.track && event.track.kind !== 'audio') return
      const stream = event.streams?.[0] || (event.track ? new MediaStream([event.track]) : null)
      if (stream) void attachRemoteAudio(s, stream)
    }
    const onStateChange = () => {
      if (active !== s || s.webrtc?.pc !== pc || w.closing) return
      const state = pc.connectionState || pc.iceConnectionState
      if (state === 'failed') {
        if (!s.rate) fallbackFromWebRTC(s)
        else detach(true)
      }
    }
    pc.onconnectionstatechange = onStateChange
    pc.oniceconnectionstatechange = onStateChange

    const offer = await pc.createOffer()
    if (active !== s || s.webrtc?.pc !== pc) return
    await pc.setLocalDescription(offer)
    await waitForIceGathering(pc, 2000)
    if (active !== s || s.webrtc?.pc !== pc) return
    const localSdp = pc.localDescription?.sdp || offer.sdp
    const response = await fetch('/api/live/webrtc', {
      method: 'POST',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sdp: localSdp, token: w.token }),
    })
    if (active !== s || s.webrtc?.pc !== pc) return
    const payload = await response.json().catch(() => null)
    if (!response.ok || !payload?.sdp || !payload?.sessionId) {
      const code = payload?.error
      if (response.status === 401 || response.status === 402 || response.status === 403 ||
          response.status === 429 || code === 'daily_cap' || code === 'credit_balance_exhausted') {
        return stop(payload?.message || '수업을 시작하지 못했어요. 사용량과 계정 설정을 확인해 주세요.')
      }
      if (!s.rate) return fallbackFromWebRTC(s)
      return stop(payload?.message || 'WebRTC 연결을 갱신하지 못했어요.')
    }
    w.sessionId = payload.sessionId || ''
    if (Number.isFinite(payload.remainingSeconds) && payload.remainingSeconds > 0) {
      clearTimeout(w.capTimer)
      w.capTimer = setTimeout(() => {
        if (active === s && s.webrtc === w) {
          stop('오늘 API 수업 상한에 닿아 수업을 마쳤어요. 나머지는 구독 음성으로 이어가세요.')
        }
      }, payload.remainingSeconds * 1000)
    }
    await pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp })
    // Re-attach an already-active camera or screen track after session renewal.
    if (s.camera?.enabled && s.camera.track && w.videoSender) {
      await w.videoSender.replaceTrack(s.camera.track)
    }
  } catch {
    if (active !== s || s.webrtc !== w || w.closing) return
    if (!s.rate) fallbackFromWebRTC(s)
    else stop('WebRTC 연결을 준비하지 못했어요.')
  }
}

function controls(s) {
  const playing = isSpeaking(s)
  if (s.check) {
    $('cut').hidden = true
    $('talk').disabled = $('camera').disabled = $('share').disabled = $('repeat').disabled = $('speed').disabled = true
    $('share').hidden = true
    $('talk').textContent = '마이크 꺼짐'
    if (s.rate) status(playing ? '점검 · 응답 재생 중' : s.muted ? '점검 · 응답 대기 중' : '점검 · 합성 음성 전송 중')
    return
  }
  const hasVideo = s.provider === 'gemini' || !!s.webrtc
  const hasShare = !!s.webrtc && canDisplayMedia()
  $('cut').hidden = !playing && !s.thinking && !s.turn
  $('cutLabel').textContent = s.thinking ? '답변 취소' : '말 끊기'
  $('talk').disabled = !s.rate || s.asking
  $('camera').disabled = !s.rate || !hasVideo
  $('share').hidden = !hasShare
  $('share').disabled = !s.rate || !hasShare
  $('talk').textContent = s.muted ? '마이크 켜기' : '음소거'
  $('talk').classList.toggle('muted', s.muted)
  $('repeat').disabled = playing || s.turn || s.thinking || !s.chunks.length
  $('speed').disabled = playing || s.turn
  if (s.rate && soundBlocked(s)) {
    $('talk').textContent = '소리 켜기'
    return status('소리 켜기를 눌러 대화를 이어가세요.')
  }
  if (s.rate) status(s.asking ? '마이크 권한 확인 중' :
    s.thinking ? (s.muted ? '답변 준비 중 · 마이크 꺼짐' : '답변 준비 중 · 다시 말하면 지금 답변은 취소돼요.') : s.muted ? '마이크 꺼짐' :
    playing ? '언제든 말을 걸어도 돼요.' : '마이크 켜짐 · 바로 말해 보세요.')
}

function send(s, type, fields) {
  if (s.ws.readyState !== WebSocket.OPEN) return
  if (s.check && type === 'end') s.check.end = performance.now()
  s.ws.send(JSON.stringify({type, ...fields}))
}

function updateCameraNote(s, message) {
  const base = s.provider === 'gemini'
    ? '카메라를 켜면 Google에 초당 최대 한 장을 보내요.'
    : s.webrtc
      ? '카메라·화면 공유는 기본 꺼짐이며, 켜면 영상이 OpenAI로 직접 전송돼요. (영상 공유 중 분당 $0.07)'
      : '음성 전용 모드예요. 카메라는 WebRTC 연결이나 Gemini 4 Live에서 켤 수 있어요.'
  $('cameraNote').textContent = (message ? message + ' ' : '') + base
}

function cameraOff(s, message) {
  const camera = s.camera
  s.camera = null
  clearInterval(camera?.timer)
  camera?.stream?.getTracks().forEach(track => track.stop())
  if (s.webrtc?.videoSender && (camera?.enabled || camera?.attached)) {
    try { Promise.resolve(s.webrtc.videoSender.replaceTrack(null)).catch(() => {}) } catch {}
  }
  $('selfView').srcObject = null
  $('selfView').hidden = true
  $('selfView').classList.remove('screen')
  $('camera').textContent = '카메라 켜기'
  $('camera').classList.remove('sharing')
  $('share').textContent = '화면 공유'
  $('share').classList.remove('sharing')
  updateCameraNote(s, message)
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
  if (!s?.rate || s.check || (s.provider === 'openai' && !s.webrtc)) return
  if (s.camera?.kind === 'camera') return cameraOff(s)
  if (s.camera) cameraOff(s)
  const camera = s.camera = { kind: 'camera' }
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
    if (s.webrtc) {
      if (!s.webrtc.videoSender) throw Error('no_video_sender')
      await s.webrtc.videoSender.replaceTrack(camera.track)
      camera.attached = true
      if (s.camera !== camera) return cameraOff(s)
    }
    view.classList.remove('screen')
    view.srcObject = stream
    view.hidden = false
    await view.play()
    if (s.camera !== camera) return
    camera.enabled = true
    $('camera').textContent = '카메라 끄기'
    $('camera').classList.toggle('sharing', true)
    if (s.webrtc) {
      $('cameraNote').textContent = 'OpenAI에 카메라 영상 공유 중 (분당 $0.07) · 음소거해도 계속돼요.'
      send(s, 'camera', {enabled:true})
      return
    }
    camera.canvas = document.createElement('canvas')
    $('cameraNote').textContent = 'Google에 영상 공유 중 · 음소거해도 계속돼요.'
    send(s, 'camera', {enabled:true})
    shareFrame(s)
    if (s.camera === camera) camera.timer = setInterval(() => shareFrame(s), 1050)
  } catch {
    if (s.camera === camera) cameraOff(s, '카메라 권한과 기기를 확인하세요. 음성으로 계속할 수 있어요.')
  }
}

$('share').onclick = async () => {
  const s = active
  if (!s?.rate || s.check || !s.webrtc || !canDisplayMedia()) return
  if (s.camera?.kind === 'screen') return cameraOff(s)
  if (s.camera) cameraOff(s)
  const camera = s.camera = { kind: 'screen' }
  const view = $('selfView')
  $('share').textContent = '요청 취소'
  $('cameraNote').textContent = '공유할 화면을 선택해 주세요.'
  try {
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
    if (s.camera !== camera) return stream.getTracks().forEach(track => track.stop())
    camera.stream = stream
    camera.track = stream.getVideoTracks()[0]
    if (!camera.track || !s.webrtc?.videoSender) throw Error('no_screen_track')
    camera.track.onended = () => {
      if (s.camera === camera) cameraOff(s, '화면 공유가 끝났어요. 음성으로 계속할 수 있어요.')
    }
    await s.webrtc.videoSender.replaceTrack(camera.track)
    camera.attached = true
    if (s.camera !== camera) return cameraOff(s)
    view.classList.toggle('screen', true)
    view.srcObject = stream
    view.hidden = false
    await view.play()
    if (s.camera !== camera) return
    camera.enabled = true
    $('share').textContent = '공유 중지'
    $('share').classList.toggle('sharing', true)
    $('cameraNote').textContent = 'OpenAI에 화면 공유 중 (분당 $0.07) · 음소거해도 계속돼요.'
    send(s, 'camera', {enabled:true})
  } catch {
    if (s.camera === camera) cameraOff(s, '화면 공유를 시작하지 못했어요. 음성으로 계속할 수 있어요.')
  }
}

// Camille picks the teaching mode herself, so the chip says so and names it in
// the language of the rest of the page.
const modeNames = {calm:'차분', conversation:'대화', immersion:'몰입'}
function showMode(s, mode) {
  if (!modeNames[mode]) return
  s.mode = mode
  $('lessonMode').textContent = '자동 · ' + modeNames[mode]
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

function duck(s, enabled) {
  if (!!s.ducked === enabled) return
  s.ducked = enabled
  const gain = s.playback.gain, now = s.ctx.currentTime
  gain.cancelScheduledValues(now)
  gain.setTargetAtTime(enabled ? .45 : 1, now, .016)
  if (enabled) gain.setTargetAtTime(1, now + .2, .016) // Restore even if the microphone stalls.
}

function clearOverlap(s) {
  duck(s, false)
  s.overlap.length = 0
}

function interrupt(s) {
  clearOverlap(s)
  // Dropping a waveform mid-sample is a step, and a step is a click. Fade the
  // tail out over 80 ms, then let the gain back for whatever plays next.
  const at = s.ctx?.currentTime, gain = s.playback?.gain
  const fade = !!gain && isSpeaking(s) && Number.isFinite(at)
  for (const src of s.sources) {
    src.onended = null
    if (!fade) src.stop()
    else try { src.stop(at + .08) } catch { src.stop() }
  }
  if (fade) {
    gain.cancelScheduledValues(at)
    gain.setTargetAtTime(0, at, .015)
    gain.setTargetAtTime(1, at + .09, .01)
  }
  s.sources.clear()
  s.remoteSpeaking = false
  clearVideo(s)
  s.chunks.length = 0
  s.stretch = null
  s.next = s.output = 0
  s.turn = s.replay = false
  s.nextUser = s.nextTutor = false
  s.cue = null
  if (s.check) {
    if (s.check.clip?.started) s.check.clip.stop()
    s.check.first = null
    s.check.samples = s.check.reply.length = 0
    s.check.played = s.timedFrames = s.lateFrames = 0
    s.check.frames = frameStats()
    s.check.gestures.clear()
    s.check.expressions.clear()
  }
  $('user').textContent = $('tutor').textContent = ''
  pinned = true
  controls(s)
}

$('cut').onclick = () => {
  const s = active
  if (s?.thinking) {
    send(s, 'interrupt')
    s.thinking = false
    return interrupt(s)
  }
  if (!isSpeaking(s) && !s?.turn) return
  cutReply(s)
}

function cutReply(s) {
  if (!s.replay && s.turn) {
    if (s.webrtc) {
      const w = s.webrtc
      clearTimeout(w.suppressTimer)
      clearTimeout(w.quietTimer)
      w.suppressed = true
      w.tapBatch.length = 0
      w.tapQuietBytes = 0
      w.suppressTimer = setTimeout(() => { if (s.webrtc === w) w.suppressed = false }, 600)
      dcSend(s, { type: 'session.instructions.append', delegation_id: null, content: 'Stop speaking now.' })
      send(s, 'lipsync_reset')
      finishWebRTCTurn(s, false)
    } else {
      send(s, 'interrupt')
      s.skipTurn = true
    }
  }
  interrupt(s)
}

function micPacket(s, data) {
  if (active !== s || s.muted || !s.rate) return
  if (!s.webrtc) {
    if (s.ws.readyState !== WebSocket.OPEN) return
    if (s.ws.bufferedAmount > 128000) return s.room ? detach(true) : stop('네트워크가 느려 전송을 중지했어요.')
    s.ws.send(data)
  }
  // Continuous PCM preserves the onset while the phone listens for an interruption.
  const samples = new Int16Array(data)
  let energy = 0
  for (const value of samples) energy += value * value
  s.input = Math.sqrt(energy / samples.length) / 32768
  const speech = s.input > Math.max(.022, s.noise * 3, s.output * .3)
  // A packet is 40 ms of 16 kHz audio: the only honest clock for talking time.
  if (speech) s.talkMe += 40
  if (speech) s.voiceAt = performance.now()
  if (speech) s.nudges = 0
  if (!speech && !isSpeaking(s)) s.noise += .04 * (s.input - s.noise)
  micMeter(s)
  const overlap = isSpeaking(s) || s.turn
  s.voiced = speech ? s.voiced + 1 : 0
  s.silence = speech ? 0 : s.silence + 1
  if (!overlap && s.voiced >= 3) s.level = s.level ? .92 * s.level + .08 * s.input : s.input
  // ponytail: volume and duration approximate a backchannel until semantic turn signals are available.
  // Match the Worker's 8-packet pre-roll. Six voiced packets can span two 40 ms gaps.
  const window = s.overlap
  if (!overlap || s.silence >= 3) window.length = 0
  else if (speech || window.length) {
    window.push(speech)
    if (window.length > 8) window.shift()
  }
  const voiced = window.filter(Boolean).length
  const sustained = window.length >= 6 && voiced >= .75 * window.length
  const direct = s.voiced >= 3 && (s.replay || s.voiced > window.length || s.input > s.level * 1.25)
  const bargeIn = speech && voiced >= 3 && (direct || sustained)
  duck(s, !bargeIn && voiced >= 3)
  const now = s.ctx.currentTime
  const q = s.check
  if (q && speech && (bargeIn || (!overlap && (s.voiced >= 3 || (q.lastVoice != null && !q.played))))) {
    // Discard a completed greeting or backchannel. Active playback follows normal barge-in.
    if (!overlap && (q.lastVoice == null || q.played || q.expressions.size || s.cue || $('tutor').textContent)) interrupt(s)
    q.lastVoice = s.voiceAt
    q.audioAt = now
  }
  if (bargeIn) return cutReply(s)
}

function micUnavailable(s, message) {
  if (active !== s) return
  if (!s.room) return stop(message)
  if (document.hidden) return detach()
  if (!s.muted) setMuted(s, true)
  s.stream?.getTracks().forEach(track => track.stop())
  if (s.mic) s.mic.port.onmessage = null
  s.stream = s.track = s.mic = null
  s.asking = false
  s.silent = true
  controls(s)
  status(message)
}

function ensureWorklet(s) {
  s.workletReady ??= s.ctx.audioWorklet.addModule('./mic.js')
  return s.workletReady
}

async function connectMic(s) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}
  })
  if (active !== s) return stream.getTracks().forEach(t => t.stop())
  s.stream = stream
  s.track = stream.getAudioTracks()[0]
  s.track.enabled = false
  s.track.onended = () => micUnavailable(s, '마이크 연결이 끊겼어요.')
  if (s.webrtc?.audioSender) {
    await s.webrtc.audioSender.replaceTrack(s.track)
    if (active !== s || s.stream !== stream) return
  }
  await ensureWorklet(s)
  if (active !== s || s.stream !== stream) return
  s.mic = new AudioWorkletNode(s.ctx, 'mic', {channelCount:1, channelCountMode:'explicit'})
  s.mic.port.onmessage = ({data}) => micPacket(s, data)
  s.ctx.createMediaStreamSource(stream).connect(s.mic).connect(s.ctx.destination)
}

// Speech sits around 0.02-0.12 of full scale, so four steps cover it.
// The slot keeps its height, so this only fades and fills bars in place.
let micMeterStep = -1
function micMeter(s) {
  const el = $('micLevel')
  const live = Boolean(s && s.rate && !s.muted)
  const level = live ? s.input || 0 : 0
  const step = level > .12 ? 3 : level > .05 ? 2 : level > .015 ? 1 : 0
  // A silent room shows nothing: three stubs under a centred status line read as
  // an ellipsis. The bars appear when the learner actually makes a sound.
  if (live && step) el.setAttribute('data-live', '')
  else el.removeAttribute('data-live')
  if (step === micMeterStep) return
  micMeterStep = step
  el.setAttribute('data-level', String(step))
}

function setMuted(s, muted) {
  clearOverlap(s)
  s.silent = s.muted = muted
  s.voiced = s.silence = 0
  s.input = 0
  s.track.enabled = !muted
  micMeter(s)
  if (!s.webrtc) send(s, muted ? 'end' : 'start')
  s.mic.port.postMessage(muted ? 'cancel' : 'start')
  controls(s)
}

function soundBlocked(s) {
  return s.ctx.state === 'suspended' || s.ctx.state === 'interrupted'
}

function audioReady(s) {
  if (active !== s || !s.rate || s.asking || s.check) return
  if (s.silent || !s.muted || soundBlocked(s)) return controls(s)
  if (s.mic) setMuted(s, false)
  else $('talk').onclick()
}

$('talk').onclick = async () => {
  if (parked) {
    parked.attempts = 0
    return resume()
  }
  const s = active
  if (!s?.rate || s.asking || s.check) return
  if (soundBlocked(s)) {
    try { await s.ctx.resume() } catch {}
    return audioReady(s)
  }
  if (!s.muted) return setMuted(s, true)
  s.asking = true
  controls(s)
  try {
    await Promise.all([s.ctx.resume(), s.mic ? null : connectMic(s)])
    if (active !== s || !s.mic) return
    s.asking = false
    setMuted(s, false)
  } catch {
    micUnavailable(s, '마이크 권한과 브라우저 설정을 확인하세요.')
  }
}

// Keep the last line in view on rotation or when search results take space,
// unless the learner scrolled up to read an earlier line.
const captions = $('captions')
let pinned = true
captions.onscroll = () => {
  pinned = captions.scrollHeight - captions.clientHeight - captions.scrollTop <= 1
}
function followCaptions() {
  // At scrollTop zero a shorter reply or larger viewport fires no scroll event.
  if (!pinned && captions.scrollHeight <= captions.clientHeight + 1) pinned = true
  if (pinned) captions.scrollTop = captions.scrollHeight
}
new ResizeObserver(followCaptions).observe(captions)

// Captions are a preference, not a per-lesson choice: a learner who reads better
// without them should not have to turn them off on every visit.
function setCaptions(on) {
  $('captions').setAttribute('aria-hidden', String(!on))
  $('subs').setAttribute('aria-pressed', String(on))
  $('subs').textContent = on ? '자막 켜짐' : '자막 꺼짐'
}
function restoreCaptions() {
  let off = false
  try { off = localStorage.getItem(captionsKey) === '0' } catch { /* Storage is optional. */ }
  setCaptions(!off)
}
$('subs').onclick = () => {
  const on = $('subs').getAttribute('aria-pressed') === 'true'
  setCaptions(!on)
  try { localStorage.setItem(captionsKey, on ? '0' : '1') } catch { /* Storage is optional. */ }
}
$('speed').onclick = () => {
  speed = speed === 1 ? .75 : 1
  showSpeed()
  try { localStorage.setItem(speedKey, String(speed)) } catch { /* Storage is optional. */ }
}

const maxFrameLag = .12 // Seconds behind the audio clock. Never delay speech for video.
function frameStats() {
  return {rendered:0, recovered:0, expired:0, merged:0, skipped:0, ended:0, gap:0}
}

// Include a stalled tail even if the last audio buffer ends before the next draw.
function frameGap(s) {
  const f = s.check?.frames
  if (f?.last == null) return
  const now = Math.min(s.ctx.currentTime, s.next)
  f.gap = Math.max(f.gap, now - f.last)
  f.last = Math.max(f.last, now)
}

function clearVideo(s) {
  clearTimeout(s.videoWake)
  s.resumeVideo = null
  const f = s.check?.frames
  if (f) {
    frameGap(s)
    f.last = null
    f.ended += s.video.length
    if (s.pose && !s.pose.counted) f.skipped++
  }
  s.anchors.clear()
  s.video.length = 0
  s.pose = null
}

// Chrome can throttle even a visible canvas to 1 Hz. Use the same watcher
// for the brief gesture before a reply and the scheduled audio itself.
function watchVideo(s, start, motion) {
  clearTimeout(s.videoWake)
  s.resumeVideo = null
  const scheduled = s.ctx.currentTime
  s.lastRAF ??= scheduled
  s.rafUntil ??= scheduled + .08
  let lastWake
  function wake() {
    if (active !== s || s.replay || document.hidden || (!s.gpu && !scene)) return
    // Give the slowest facial release (4/s) four time constants to settle.
    if (!isSpeaking(s) && (!s.cue || performance.now() >= (s.cue.until ? s.cue.until+1000 : s.cue.at+1200))) return
    if (soundBlocked(s)) {
      s.resumeVideo = wake
      lastWake = undefined
      return
    }
    s.resumeVideo = null
    const now = s.ctx.currentTime
    // The clock can stall before statechange, or drain before onended.
    let wait = now === lastWake || (s.sources.size && now >= s.next) ? .2 : s.rafUntil - now
    lastWake = now
    if (wait <= 0) {
      // Leave the last draw slot for the first synchronized mouth pose.
      if (now >= start || (motion && start - now >= .024)) draw(s, true)
      wait = s.pose && !s.pose.counted ? .012 : Math.min(.04, (s.video[0]?.at ?? now + .04) - now)
    }
    s.videoWake = setTimeout(wake, Math.max(8, Math.ceil(wait * 1000)))
  }
  const first = Math.max(motion ? scheduled : start, s.rafUntil)
  s.videoWake = setTimeout(wake, Math.max(8, Math.ceil((first - scheduled) * 1000)))
}

function animate() {
  requestAnimationFrame(animate)
  const s = active
  if (s?.ctx && !s.replay) {
    const now = s.ctx.currentTime
    // A lone rAF during a stall does not mean normal cadence has returned.
    if (s.lastRAF == null || now - s.lastRAF < .08) s.rafUntil = now + .08
    s.lastRAF = now
    if (s.check && s.sources.size) frameGap(s)
  }
  draw(s, false)
}

function draw(s, recovered) {
  const speaking = isSpeaking(s)
  // A stalled learner hears one short invitation instead of dead air.
  const quiet = performance.now() - Math.max(s?.voiceAt ?? 0, s?.lastTurnAt ?? 0, s?.started ?? 0)
  // A new lesson opens with one short hello instead of an empty screen.
  // Retry while the tutor has stayed silent; the Worker drops these until it listens.
  if (s && !s.check && s.rate && !s.thinking && !speaking && !s.greeted && !s.voiceAt && quiet > 3000 &&
      (s.greets ?? 0) < 3 && (!s.greetAt || performance.now() - s.greetAt > 10000)) {
    s.greets = (s.greets ?? 0) + 1
    s.greetAt = performance.now()
    s.lastTurnAt = performance.now()
    if (s.webrtc) dcSend(s, { type: 'session.instructions.append', delegation_id: null, content: OAI_GREETING })
    else send(s, 'nudge', { greeting: true })
  }
  if (s && !s.check && s.rate && !s.muted && !s.thinking && !speaking && (s.nudges ?? 0) < 2 && quiet > 25000) {
    s.nudges = (s.nudges ?? 0) + 1
    s.lastTurnAt = performance.now()
    if (s.webrtc) dcSend(s, { type: 'session.instructions.append', delegation_id: null, content: OAI_INVITATION })
    else send(s, 'nudge')
  }
  let volume = 0, vowel = .4, bright = .4, voiced = 1
  if (speaking) {
    s.meter.getFloatTimeDomainData(s.pcm)
    let energy = 0
    for (const value of s.pcm) energy += value * value
    const rms = Math.sqrt(energy / s.pcm.length)
    s.output = Math.max(s.output * .92, rms)
    volume = Math.min(1, rms * 7)
    if (scene) {
      s.meter.getByteFrequencyData(s.bins)
      const shape = mouth(s.bins, s.ctx.sampleRate / s.meter.fftSize)
      // Band share sees only low vowels; F1 lifts /e/, /o/ and the schwa without
      // opening the close ones. A hiss reports no voice and contributes nothing.
      const measured = Math.max(shape.open, f1Open(s.pcm, s.ctx.sampleRate) * shape.voice)
      // Half a frame of memory. A one-frame vowel spike moved the jaw .61 of its
      // travel in 40 ms on "fr-s"; blending cuts the largest step to .53 without
      // changing the mean opening.
      vowel = s.vowel = (s.vowel ?? measured) * .5 + measured * .5
      bright = shape.bright
      voiced = shape.voice
    }
  } else if (s) s.output = 0
  const userVoice = !s?.muted && performance.now() - s?.voiceAt < 120 ? Math.min(1, s.input * 8) : 0
  if (s?.gpu) {
    const now = s.ctx.currentTime
    for (const [id, at] of s.anchors) if (now-at > 1) s.anchors.delete(id)
    const f = s.check?.frames
    // Batches can arrive out of order. Age on the audio clock, never rewind.
    const previous = s.pose
    while (s.video.length && s.video[0].at <= now) {
      const next = s.video.shift()
      if (now - next.at > maxFrameLag) {
        if (f) f.expired++
      } else if (s.pose && next.at <= s.pose.at) {
        if (f) f.merged++
      } else {
        if (f && s.pose !== previous) f.merged++
        s.pose = next
      }
    }
    if (s.pose && now - s.pose.at > maxFrameLag) s.pose = null
    if (f && previous && previous !== s.pose && !previous.counted) f.skipped++
  }
  try {
    const rendered = scene?.update({ speaking, listening:!s || !s.muted, volume, vowel, spread:bright, voiced, userVoice,
      userCaption:s?.userCaptionAt ? { text:s.userCaption || '', at:s.userCaptionAt } : undefined,
      pose:s?.pose?.data, mode:s?.mode,
      heldPose:s?.pose?.counted, thinking:!!s?.thinking, resumed:performance.now() < s?.resumedUntil, cue:s ? s.cue : preview })
    // false is a rendered basic frame. A skipped paint returns undefined.
    if (typeof rendered === 'boolean' && s?.check?.clip?.started) s.check.clip.requestFrame()
    if (rendered === true && s?.pose && !s.pose.counted) {
      s.pose.counted = true
      if (s.check) {
        s.check.frames.rendered++
        if (recovered) s.check.frames.recovered++
      }
    }
  } catch { fallback() }
}
requestAnimationFrame(animate)

// Slowing the read used to lower the voice with it, because playbackRate moves
// pitch as well as speed. A learner needs the pitch they are learning from, so
// the samples are stretched instead: overlap-add frames whose start is chosen
// where the waveform still matches the end of the previous frame (WSOLA).
// Measured on French TTS at 0.75x: 236 Hz in, 231 Hz out, and the sample-to-
// sample jump distribution unchanged, so the seams do not click.
function stretcher(rate, speed) {
  const n = Math.round(.04 * rate), hop = n >> 1
  // An 8 ms search at a stride of 4 measures the same thing as the 12 ms/1
  // search it replaces: same output ratio, same sample-to-sample jumps, and
  // 4.4x less CPU (20.7 -> 4.7 ms per second of speech on a 14 s French clip).
  const step = Math.round(hop * speed), span = Math.round(.008 * rate), stride = 4
  const win = new Float32Array(n)
  for (let i = 0; i < n; i++) win[i] = .5 - .5 * Math.cos(2 * Math.PI * i / n)
  let input = new Float32Array(rate), used = 0, frame = 0, prev = 0, haveTail = false
  const tail = new Float32Array(hop), out = []
  return {
    push(chunk) {
      if (used + chunk.length > input.length) {
        const wider = new Float32Array(Math.max(input.length * 2, used + chunk.length))
        wider.set(input.subarray(0, used))
        input = wider
      }
      input.set(chunk, used)
      used += chunk.length
      for (;;) {
        const nominal = Math.round(frame * step)
        if (nominal + n + span >= used) break
        // Keep the waveform continuous: search around the nominal point for the
        // start that best continues the tail of the frame already emitted.
        let best = -Infinity, at = nominal
        for (let d = -span; d <= span; d += stride) {
          const start = nominal + d
          if (start < 0 || start + n >= used) continue
          let sum = 0
          for (let i = 0; i < hop; i += stride) sum += input[prev + hop + i] * input[start + i]
          if (sum > best) { best = sum; at = start }
        }
        for (let i = 0; i < hop; i++) {
          const mine = input[at + i] * win[i]
          out.push(haveTail ? tail[i] + mine : mine)
        }
        for (let i = 0; i < hop; i++) tail[i] = input[at + hop + i] * win[hop + i]
        haveTail = true
        prev = at
        frame++
      }
      if (!out.length) return null
      const fresh = Float32Array.from(out)
      out.length = 0
      return fresh
    },
  }
}

function play(s, buf, id, arrival) {
  const src = s.ctx.createBufferSource()
  // A stretched buffer already carries the slow timing, so it plays at 1.0.
  const rate = buf.stretch ? 1 : speed
  src.buffer = buf
  src.playbackRate.value = rate
  src.connect(s.meter)
  const now = s.ctx.currentTime
  const start = Math.max(s.next, now + (s.sources.size ? .005 : (s.gpu && !s.replay ? .22 : .06)))
  if (!s.replay && !s.sources.size) {
    const motion = scene && !matchMedia('(prefers-reduced-motion: reduce)').matches
    if (s.check) s.check.frames.last = start
    if (s.gpu || motion) watchVideo(s, start, motion)
  }
  const q = s.check?.lastVoice != null && s.silence > 0 ? s.check : null
  const cue = !s.replay && s.cue
  const at = performance.now()
  if ((q && !q.first) || cue?.until > at) {
    // Match the Worker's voiced PCM threshold. The scheduled sample includes
    // the playback buffer and any leading silence, even on a slow audio clock.
    const onset = buf.getChannelData(0).findIndex(sample => Math.abs(sample) > 140 / 32768)
    if (onset >= 0) {
      const scheduled = at + (start - now + onset / (s.rate * rate)) * 1000
      if (q && !q.first) q.first = {arrival, scheduled, drift:Math.round(at - q.lastVoice - (now - q.audioAt) * 1000)}
      // Only shorten the tail. Never restart the expression or the hand.
      if (cue?.until) cue.until = Math.max(cue.at+1200, Math.min(cue.until, scheduled+320))
    }
  }
  if (q) {
    // Preserve scheduling order. Only publish after all sources have ended.
    q.samples += buf.length
    if (q.samples <= s.rate * 10) q.reply.push(buf)
    else {
      q.reply.length = 0
      q.clip?.stop()
    }
  }
  src.onended = () => {
    if (active !== s || !s.sources.delete(src)) return
    if (q) q.played += buf.duration / rate
    if (!s.sources.size) {
      clearVideo(s)
      if (!s.replay && s.cue?.until + 1000 > performance.now()) watchVideo(s, s.ctx.currentTime, true)
      if (!s.turn) clearOverlap(s)
      s.replay = false
      controls(s)
      finishCheck(s)
    }
  }
  if (s.gpu && id != null) s.anchors.set(id, start)
  src.start(start)
  q?.clip?.include(src)
  s.sources.add(src)
  s.talkHer += buf.duration / rate * 1000
  s.next = start + buf.duration / rate
}

$('repeat').onclick = () => {
  const s = active
  if (!s || $('repeat').disabled) return
  s.replay = true
  clearVideo(s)
  s.next = 0
  for (const buf of s.chunks) play(s, buf)
  controls(s)
}

function receive(s, msg) {
  const now = s.ctx.currentTime
  switch (msg.type) {
    case 'cue':
      if (!s.skipTurn) {
        const cue = {expression:msg.expression, gesture:msg.gesture}
        if (s.check) {
          if (['wave','one','two','three','open_palm','thumbs_up'].includes(msg.gesture)) s.check.gestures.add(msg.gesture)
          // First accepted signal per expression, not a measurement of rendered motion.
          if (['smile','amused','sympathetic','surprised','curious','nod'].includes(msg.expression) &&
              !s.check.expressions.has(msg.expression)) s.check.expressions.set(msg.expression, performance.now())
        }
        s.cue = {...cue, at:performance.now()}
        if (scene && !s.sources.size && !s.replay && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
          // Cover a 1.6 s voice lead, 220 ms GPU buffer and first syllables.
          if (!s.turn && cue.gesture === 'none' &&
              ['smile','amused','sympathetic'].includes(cue.expression)) s.cue.until = s.cue.at + 2200
          if (s.check?.lastVoice != null && s.muted && s.silence > 0) s.check.clip?.include()
          watchVideo(s, now, true)
        }
      }
      break
    case 'thinking':
      s.thinking = msg.active
      if (s.thinking) {
        $('avatarStatus').hidden = true
        s.nextUser = s.nextTutor = false
        $('user').textContent = $('tutor').textContent = ''
        pinned = true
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
      if (s.check && msg.failedTurn === true) return stop('점검 실패 · ' + (msg.message || '음성 답변을 받지 못했어요.'))
      if (s.gpu || s.rate) {
        $('avatarStatus').hidden = false
        $('avatarStatus').textContent = msg.message
        s.notice = true
      } else status(msg.message)
      if (msg.gpu === false) {
        s.gpu = false
        if (s.webrtc?.delay) s.webrtc.delay.delayTime.value = 0
        clearVideo(s)
      }
      break
    case 'error':
      stop(msg.message || '대화 연결에 실패했어요.')
      break
    case 'webrtc_init':
      if (!s.webrtc) s.webrtc = createWebRTCState()
      void openWebRTC(s, msg)
      break
    case 'webrtc_ready':
      break
    case 'ready': {
      if (s.timer || (s.gpu && !msg.gpu) || ![16000,24000].includes(msg.rate)) throw Error()
      clearTimeout(s.wait)
      s.rate = msg.rate
      if (s.attempts) s.resumedUntil = performance.now() + 1200
      s.attempts = s.since = 0
      s.started ??= performance.now()
      s.timer = setInterval(() => clock(Math.floor((performance.now()-s.started)/1000)), 1000)
      if (s.gpu) $('avatarStatus').textContent = 'Camille · GPU 립싱크 연결됨'
      s.notice = false
      if (s.check) return runCheck(s)
      tab('Camille · 수업 중')
      audioReady(s)
      break
    }
    case 'interrupt':
      if (!msg.ack) {
        // A local cut already stopped playback. Keep any learner captions since then.
        if (!s.skipTurn) interrupt(s)
        s.skipTurn = false
      }
      break
    case 'caption': {
      if (!['user','tutor'].includes(msg.role) || (msg.role === 'tutor' && s.skipTurn)) break
      // ponytail: without transcript turn IDs, append late fragments through
      // queued playback unless a new PCM packet has reopened the stream.
      const queuedTail = !s.turn && s.sources.size
      if (msg.role === 'user' && s.nextUser && !queuedTail) {
        s.nextUser = false
        note(s, 'user', $('user').textContent)
        $('user').textContent = ''
        $('sources').hidden = true
      } else if (msg.role === 'tutor' && s.nextTutor && !queuedTail) {
        if (s.nextUser) $('user').textContent = ''
        note(s, 'tutor', $('tutor').textContent)
        $('tutor').textContent = ''
        pinned = true
        s.nextUser = s.nextTutor = false
      }
      $(msg.role).textContent += msg.text
      if (msg.role === 'user') {
        s.said = $('user').textContent
        s.userCaptionAt = performance.now()
        s.userCaption = msg.text
      }
      else for (const phrase of quoted($('tutor').textContent)) {
        s.phrases ||= []
        if (s.phrases.length < 4 && !s.phrases.includes(phrase)) s.phrases.push(phrase)
      }
      followCaptions()
      break
    }
    case 'audio': {
      s.greeted = true
      // A notice explains the answer that raised it, so the next one clears it.
      if (s.notice) {
        s.notice = false
        $('avatarStatus').hidden = !s.gpu
        $('avatarStatus').textContent = s.gpu ? 'Camille · GPU 립싱크 연결됨' : ''
      }
      if (s.skipTurn || soundBlocked(s)) break
      const arrival = s.check && !s.check.first ? performance.now() : null
      const bytes = atob(msg.data)
      if (!s.rate || !bytes.length || bytes.length % 2) throw Error()
      if (s.replay) interrupt(s)
      const pcm = new Float32Array(bytes.length / 2)
      for (let i = 0; i < pcm.length; i++) {
        const v = bytes.charCodeAt(2*i) | (bytes.charCodeAt(2*i+1) << 8)
        pcm[i] = (v >= 32768 ? v - 65536 : v) / 32768
      }
      let buf
      if (speed === 1 || s.check) {
        buf = s.ctx.createBuffer(1, pcm.length, s.rate)
        buf.getChannelData(0).set(pcm)
      } else {
        // Slow mode stretches the band it already plays, one reply at a time.
        s.stretch ??= stretcher(s.rate, speed)
        const flat = s.stretch.push(pcm)
        // The first packets only fill one analysis frame, so nothing plays yet.
        if (!flat) break
        buf = s.ctx.createBuffer(1, flat.length, s.rate)
        buf.getChannelData(0).set(flat)
        buf.stretch = true
      }
      if (!s.check) {
        if (!s.turn) s.chunks.length = 0
        s.chunks.push(buf)
      }
      s.turn = true
      const first = !s.sources.size
      play(s, buf, msg.id, arrival)
      if (first) controls(s)
      break
    }
    case 'frames': {
      const start = s.anchors.get(msg.id)
      if (start == null || msg.fps !== 25 || !isSpeaking(s)) break
      s.anchors.delete(msg.id)
      s.timedFrames += msg.frames.length
      const rateScale = s.webrtc ? 1 : speed
      msg.frames.forEach((packed, i) => {
        const at = start + i / (msg.fps * rateScale)
        if (at >= now - maxFrameLag) s.video.push({ at, data:Uint8Array.from(atob(packed), c => c.charCodeAt(0)) })
        else s.lateFrames++
      })
      s.video.sort((a,b) => a.at - b.at)
      break
    }
    case 'end':
      s.turns = (s.turns || 0) + 1
      s.stretch = null
      if (!isSpeaking(s)) clearOverlap(s)
      s.nextUser = s.nextTutor = !!$('tutor').textContent
      s.skipTurn = s.turn = false
      s.lastTurnAt = performance.now()
      controls(s)
      finishCheck(s)
      break
  }
}

$('begin').onclick = async () => {
  if (active || parked) return
  update()
  if (!$('begin').disabled) return start()
}

// Validate locally before opening a paid connection. Only the PCM data chunk is sent.
async function prepareCheck(q, file) {
  if (!file.size || file.size > 324096) throw Error()
  const bytes = new Uint8Array(await file.arrayBuffer())
  const wav = new DataView(bytes.buffer)
  const tag = i => String.fromCharCode(...bytes.subarray(i, i + 4))
  if (tag(0) !== 'RIFF' || wav.getUint32(4,true) !== bytes.length - 8 || tag(8) !== 'WAVE' ||
      tag(12) !== 'fmt ' || wav.getUint32(16,true) !== 16 || wav.getUint16(20,true) !== 1 ||
      wav.getUint16(22,true) !== 1 || wav.getUint32(24,true) !== 16000 || wav.getUint16(34,true) !== 16) throw Error()
  let i = 36
  while (tag(i) !== 'data') {
    const size = wav.getUint32(i + 4,true)
    i += 8 + size + size % 2
  }
  const n = wav.getUint32(i + 4,true)
  if (!n || n % 2 || n > 320000 || i + 8 + n > bytes.length) throw Error()
  // Feed 40 ms packets with a silent tail longer than Calm's 35-packet pause.
  q.pcm = new Uint8Array((Math.ceil(n / 1280) + 36) * 1280)
  q.pcm.set(bytes.subarray(i + 8, i + 8 + n))
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 320
  const pen = canvas.getContext('2d')
  pen.fillStyle = '#fff'
  pen.fillRect(0, 0, 320, 320)
  const [color, fill] = [['빨간색','#e00000'],['파란색','#003bea'],['초록색','#00a02c']][Math.floor(Math.random()*3)]
  const round = Math.random() < .5
  pen.fillStyle = fill
  if (round) {
    pen.arc(160, 160, 104, 0, 2*Math.PI)
    pen.fill()
  } else pen.fillRect(56, 56, 208, 208)
  q.shape = color + (round ? ' 원' : ' 정사각형')
  q.image = canvas.toDataURL('image/jpeg', .7).split(',')[1]
  if (!q.image?.startsWith('/9j/') || q.image.length > 65536) throw Error()
}

function clearCheckResult() {
  $('qualityResult').textContent = ''
  $('clipStatus').textContent = ''
  const clip = $('saveClip')
  clip.hidden = true
  if (clip.href) URL.revokeObjectURL(clip.href)
  clip.removeAttribute('href')
  clip.download = ''
  const link = $('saveReply'), player = $('replyAudio')
  if (!link.href) return
  $('checkReply').hidden = true
  player.pause()
  player.removeAttribute('src')
  player.load()
  URL.revokeObjectURL(link.href)
  link.removeAttribute('href')
  link.download = ''
}

$('saveReply').onclick = () => { $('saveReply').download = 'camille-reply-' + Date.now() + '.wav' }
$('saveClip').onclick = () => { $('saveClip').download = 'camille-reply-' + Date.now() + '.webm' }

// Start on the first eligible tutor cue or a scheduled tutor buffer.
// The camera and the prompt are never connected to either track.
function prepareClip({check:q, ctx}) {
  if (!scene || !globalThis.MediaRecorder) return
  let video, sound, recorder, timer, keep, delayed, bytes = 0
  const chunks = []
  const stop = (wav = '') => {
    q.clip = null
    clearTimeout(timer)
    keep = wav
    delayed = q.frames.gap > maxFrameLag
    try { if (recorder?.state === 'recording') recorder.stop() } catch { keep = '' }
    video?.stop()
    sound?.stop()
    if (!keep) chunks.length = 0
  }
  try {
    const mimeType = ['video/webm;codecs=vp8,opus','video/webm'].find(t => MediaRecorder.isTypeSupported(t))
    if (!mimeType) return
    const manual = !!globalThis.CanvasCaptureMediaStreamTrack?.prototype.requestFrame
    video = $('camille3d').captureStream(manual ? 0 : 30).getVideoTracks()[0]
    const bus = ctx.createMediaStreamDestination()
    sound = bus.stream.getAudioTracks()[0]
    recorder = new MediaRecorder(new MediaStream([video,sound]), {mimeType, videoBitsPerSecond:1600000})
    recorder.onerror = () => stop()
    recorder.ondataavailable = ({data}) => {
      if (!q.clip && !keep) return
      bytes += data.size
      if (bytes > 5 * 1024 * 1024) return stop()
      if (data.size) chunks.push(data)
    }
    recorder.onstop = () => {
      if (q.clip) return stop()
      // A new check, navigation, or ordinary lesson revokes the companion WAV.
      if (!keep || !chunks.length || document.hidden || $('saveReply').href !== keep) return
      $('saveClip').href = URL.createObjectURL(new Blob(chunks, {type:'video/webm'}))
      $('saveClip').hidden = false
      $('clipStatus').textContent = delayed ? '화면 갱신이 지연돼 일부 장면이 빠졌을 수 있어요. ' : ''
    }
    q.clip = {
      stop,
      requestFrame() {
        try { if (manual) video.requestFrame() } catch { stop() }
      },
      include(source) {
        try {
          source?.connect(bus)
          if (this.started) return
          this.started = true
          recorder.start(500)
          // 10 s of reply plus scheduling lead and a short inter-phrase gap.
          timer = setTimeout(() => stop(),12000)
        } catch { stop() }
      }
    }
  } catch { stop() }
}

function showCheckReply({check, rate}) {
  const {reply, samples} = check
  if (document.hidden || !reply.length) return
  // Rebuild PCM16 from completed tutor buffers only, at the provider's original speed.
  const bytes = new Uint8Array(44 + samples * 2)
  const wav = new DataView(bytes.buffer)
  const text = new TextEncoder()
  bytes.set(text.encode('RIFF....WAVEfmt '))
  wav.setUint32(4, bytes.length - 8, true)
  wav.setUint32(16, 16, true)
  wav.setUint16(20, 1, true)
  wav.setUint16(22, 1, true)
  wav.setUint32(24, rate, true)
  wav.setUint32(28, rate * 2, true)
  wav.setUint16(32, 2, true)
  wav.setUint16(34, 16, true)
  bytes.set(text.encode('data'), 36)
  wav.setUint32(40, samples * 2, true)
  let i = 44
  for (const buf of reply) for (const sample of buf.getChannelData(0)) {
    wav.setInt16(i, sample * 32768, true)
    i += 2
  }
  $('replyAudio').src = $('saveReply').href = URL.createObjectURL(new Blob([bytes], {type:'audio/wav'}))
  $('checkReply').hidden = false
  if (check.makeClip) {
    $('clipStatus').textContent = '영상이 준비되지 않으면 WAV로 확인해 주세요.'
    check.clip?.stop($('saveReply').href)
  }
}

function finishCheck(s) {
  if (!s.check?.played || !s.muted || s.turn || s.sources.size) return
  try { showCheckReply(s) } finally { stop('점검을 마쳤어요.') }
}

function runCheck(s) {
  const q = s.check
  if (q.makeClip) prepareClip(s)
  s.wait = setTimeout(() => { if (active === s) stop('점검 제한 시간 45초가 지났어요.') }, 45000)
  $('cameraNote').textContent = s.provider === 'gemini'
    ? '합성 영상 · ' + q.shape + ' · 카메라 꺼짐'
    : '음성 전용 점검 · 카메라 꺼짐'
  s.muted = false
  s.voiced = s.silence = 0
  send(s, 'start')
  if (s.provider === 'gemini') send(s, 'camera', {enabled:true})
  controls(s)
  let offset = 0
  q.timer = setInterval(() => {
    if (active !== s || !q.pcm) return
    if (s.provider === 'gemini' && offset % (27 * 1280) === 0) send(s, 'video', {data:q.image})
    micPacket(s, q.pcm.slice(offset, offset + 1280).buffer)
    if (active !== s) return
    offset += 1280
    if (offset < q.pcm.length) return
    clearInterval(q.timer)
    q.pcm = q.image = null
    s.muted = true
    send(s, 'end')
    if (q.lastVoice == null) return stop('합성 음성을 감지하지 못해 점검을 중지했어요.')
    controls(s)
    finishCheck(s)
  }, 40)
}

$('check').onclick = () => {
  const file = $('sample').files?.[0]
  if (!file || active || parked || document.hidden || $('diagnostics').hidden || !$('diagnostics').open) return
  update()
  if (!$('check').disabled) return start(null, file)
}

async function start(saved, file) {
  stopGpuPoll()
  $('diagnostics').open = false
  $('sample').value = ''
  const makeClip = !!file && $('makeClip').checked
  $('makeClip').checked = false
  clearCheckResult()
  $('check').disabled = true
  const gpu = !!saved?.room || $('gpu').checked
  // A one-shot check has no resumable room. Socket loss also ends GPU use.
  const room = saved?.room || (gpu && !file ? crypto.randomUUID() : null)
  const provider = saved?.provider || choice().value
  const useWebRTC = provider === 'openai' && !file && typeof globalThis.RTCPeerConnection === 'function'
  const s = active = {
    provider, room,
    webrtc: useWebRTC ? createWebRTCState() : null, remoteSpeaking: false,
    attempts:saved ? (saved.attempts || 0) + 1 : 0, started:saved?.started, since:saved?.since, phrases:saved?.phrases,
    gpu, check:file ? {gpu, makeClip, gestures:new Set(), expressions:new Map(), played:0, frames:frameStats(), samples:0, reply:[]} : null,
    muted:true, sources:new Set(), anchors:new Map(), video:[], chunks:[],
    timedFrames:0, lateFrames:0, level:0, stage:level(), said:saved?.said ?? '',
    talkMe:0, talkHer:0,
    next:0, input:0, output:0, noise:.003, overlap:[], silent:!!file || (saved?.silent ?? $('startMuted').checked)
  }
  $('setup').hidden = $('privacy').hidden = true
  $('practice').hidden = false
  pinned = true
  // The button that started the call is gone from the page. Hand the keyboard
  // to the lesson panel so it does not fall back to <body>.
  if (!saved) $('practice').focus({ preventScroll: true })
  if (!saved) window.scrollTo(0, 0)
  $('avatarStatus').hidden = !s.gpu
  $('avatarStatus').textContent = ''
  if (s.provider === 'gemini') showMode(s, saved?.mode || 'conversation')
  else { s.mode = undefined; $('lessonMode').hidden = true }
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
    s.meter.smoothingTimeConstant = 0
    // The default .8 smooths every spectrum with a ~75-150 ms constant, longer
    // than a French syllable, so the mouth arrived after the sound. The frame
    // blend in draw() is the only smoothing this face needs.
    s.playback = s.ctx.createGain()
    s.meter.connect(s.playback)
    s.playback.connect(s.ctx.destination)
    s.pcm = new Float32Array(s.meter.fftSize)
    s.bins = new Uint8Array(s.meter.frequencyBinCount)
    s.ctx.onstatechange = () => {
      if (s.ctx.state === 'running') s.resumeVideo?.()
      if (s.gpu) audioReady(s)
    }
    if (s.check) {
      s.wait = setTimeout(() => { if (active === s) stop('점검 오디오를 준비하지 못했어요.') }, 10000)
      await Promise.all([s.ctx.resume(), prepareCheck(s.check, file)])
      clearTimeout(s.wait)
    } else if (s.gpu) {
      // Mobile autoplay may wait for a gesture. Never block GPU startup or a reattach on it.
      Promise.resolve(s.ctx.resume()).catch(() => {})
      try { sessionStorage.setItem(roomKey, JSON.stringify({provider:s.provider, room})) } catch {}
    } else await Promise.all([s.ctx.resume(), s.silent ? null : connectMic(s)])
    if (active !== s) return
    const url = new URL('/api/live', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.searchParams.set('provider', s.provider)
    url.searchParams.set('gpu', s.gpu ? '1' : '0')
    url.searchParams.set('continuous', '1')
    url.searchParams.set('level', level())
    url.searchParams.set('memory', $('keepTalk').checked ? '1' : '0')
    if (s.webrtc) url.searchParams.set('transport', 'webrtc')
    try { localStorage.setItem(levelKey, level()) } catch { /* Storage is optional. */ }
    if (room) url.searchParams.set('room', room)
    if (saved) url.searchParams.set('resume', '1')
    const warmReady = s.gpu && !saved && gpuWarm?.state === 'ready'
    status(saved ? '기존 수업에 다시 연결하고 있어요.' : warmReady ? 'GPU 준비 완료 · 음성 모델 연결 중' : s.gpu ? '얼굴이 준비되면 대화를 시작해요.' : '음성 모델 연결 중')
    s.wait = setTimeout(() => {
      if (active === s) stop('연결 준비 시간이 초과됐어요.')
    }, s.gpu ? 360000 : 40000)
    const ws = s.ws = new WebSocket(url)
    ws.onmessage = ({data}) => {
      if (active !== s) return
      try { receive(s, JSON.parse(data)) } catch { stop('올바른 음성 응답을 받지 못했어요.') }
    }
    ws.onclose = event => {
      if (active !== s) return
      if (event?.code === 4001) return stop('다른 화면에서 이 수업을 이어가고 있어요.', true)
      // A first socket that never opened did not drop a call. Parking it would
      // retry a refusal for ten minutes, so ask why and stop instead. A resumed
      // lesson may still be waiting on the server, so it keeps its retries.
      if (!s.rate && !s.attempts) return refused(s)
      detach(true)
    }
  } catch (error) {
    if (active === s && s.check) return stop('점검 준비 실패 · 10초 이내의 16kHz 모노 PCM 16비트 WAV와 브라우저 오디오를 확인하세요.')
    if (active === s) stop(error.name === 'NotAllowedError'
      ? '마이크 권한을 허용하거나 ‘마이크 끄고 시작’을 선택하세요.'
      : '음성 연결을 준비하지 못했어요. 브라우저와 마이크를 확인하세요.')
  }
}
