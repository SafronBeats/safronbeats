/* Hi-Fi Walnut — Safron Beats listening room.
 * Visual + interaction language adapted from the reference vinyl listening room
 * (miaai-lab 057). Audio is REAL: each beat's preview MP3 plays through an
 * <audio> element; a WebAudio analyser tap drives the VU meters. Each beat is
 * one "record": the crate swaps records, the tonearm tracks the groove as the
 * track progresses, the label shows beat metadata.
 */
(() => {
'use strict';
const $ = id => document.getElementById(id);
const reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

// ── Parent-page command channel (the homepage beats grid) ──
// The homepage posts { type: 'hifiwalnut:play-beat', id } (slug or id) when a beat
// card is clicked; the record player answers with { type: 'hifiwalnut:state', playing, beat }
// so the parent can keep the card marked. Audio loads only after an explicit play.
let pendingPlayBeat = null;
function playBeatRequest(slugOrId) {
  const i = BEATS.findIndex(b => b.slug === slugOrId || b.id === slugOrId);
  if (i < 0) return;
  if (i === beatIdx) { toggle(); return; }   // same beat → toggle play/pause
  (async () => {
    await gotoBeat(i);
    if (!playing) await play();
  })();
}
window.addEventListener('message', (e) => {
  if (!e || e.origin !== location.origin) return;
  const d = e.data;
  if (!d || d.type !== 'hifiwalnut:play-beat') return;
  if (!BEATS.length) { pendingPlayBeat = d.id; return; }   // beats still loading
  playBeatRequest(d.id);
});
function emitState() {
  if (!document.documentElement.classList.contains('embed')) return;
  const b = BEATS[beatIdx];
  try { parent.postMessage({ type: 'hifiwalnut:state', playing: playing, beat: b ? b.slug : null }, location.origin); } catch (e) {}
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/* ================= catalogue ================= */
const BEATS = [];            // { id, slug, title, bpm, key, mood, genre, cover, preview, duration }
let beatIdx = 0;
let playing = false, busy = false, runout = false;
let vol = 0.7, muted = false;
let motorOn = false, omega = 0, spin = 0;

// tonearm geometry (proven reference math): stylus = pivot + 500·(cos θ, sin θ),
// θ solved so the stylus sits r units from the spindle.
const PX = 850, PY = 150, CX = 400, CY = 390, AL = 500;
const REST = 90, R_OUT = 291, R_IN = 128;
const KX = PX - CX, KY = PY - CY, KR = Math.hypot(KX, KY), KPHI = Math.atan2(-KY, KX);
function angleForRadius(r) {
  const k = (r * r - KR * KR - AL * AL) / (2 * AL);
  return (Math.acos(clamp(k / KR, -1, 1)) - KPHI) * 180 / Math.PI;
}
function radiusAt(frac) { return R_OUT - (R_OUT - R_IN) * clamp(frac, 0, 1); }
const arm = { angle: REST, lift: 0, follow: false };

/* ================= DOM ================= */
const audioEl = $('audioEl');
const record = $('record'), strobe = $('strobe'), slot = $('slot'), specular = $('specular');
const armRot = $('armRot'), armShadowRot = $('armShadowRot'), armShadowOff = $('armShadowOff'), cueLever = $('cueLever');
const deckBtn = $('deckBtn'), recHit = $('recHit'), led33 = $('led33');
const amp = $('amp'), ndL = $('ndL'), ndR = $('ndR'), pkL = $('pkL'), pkR = $('pkR');
const knob = $('knob'), pointer = $('pointer'), muteBtn = $('mute');
const tracksEl = $('tracks'), ttitle = $('ttitle'), fillbar = $('fillbar'), phead = $('phead'), prog = $('prog');
const tEl = $('tEl'), tDur = $('tDur');
const bPlay = $('bPlay'), bPrev = $('bPrev'), bNext = $('bNext');
const sleevesEl = $('sleeves'), leaseLink = $('leaseLink');

/* ================= audio graph ================= */
let actx = null, srcNode = null, master, musicBus, anL, anR, bufL, bufR;
function ensureAudio() {
  if (actx) { if (actx.state === 'suspended') actx.resume(); return true; }
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return false;
  try {
    actx = new AC();
    master = actx.createGain(); master.gain.value = 0;
    musicBus = actx.createGain(); musicBus.gain.value = 0.9;
    const warm = actx.createBiquadFilter(); warm.type = 'lowpass'; warm.frequency.value = 9000; warm.Q.value = 0.4;
    srcNode = actx.createMediaElementSource(audioEl);
    srcNode.connect(musicBus); musicBus.connect(warm); warm.connect(master);
    master.connect(actx.destination);
    const split = actx.createChannelSplitter(2); master.connect(split);
    anL = actx.createAnalyser(); anR = actx.createAnalyser(); anL.fftSize = anR.fftSize = 2048;
    split.connect(anL, 0); split.connect(anR, 1);
    bufL = new Float32Array(anL.fftSize); bufR = new Float32Array(anR.fftSize);
    applyVolume(true);
    return true;
  } catch (e) { actx = null; return false; }
}
function applyVolume(now) {
  if (!actx) return;
  const v = muted ? 0 : vol * vol * 1.05;
  master.gain.setTargetAtTime(v, actx.currentTime, now ? 0.01 : 0.06);
}
function needleThump(big) {
  if (!actx) return;
  const t = actx.currentTime;
  const o = actx.createOscillator(), g = actx.createGain();
  o.type = 'sine';
  o.frequency.setValueAtTime(big ? 90 : 110, t);
  o.frequency.exponentialRampToValueAtTime(40, t + 0.18);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.linearRampToValueAtTime(big ? 0.32 : 0.12, t + 0.006);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.3);
  o.connect(g); g.connect(master); o.start(t); o.stop(t + 0.35);
}

/* ================= arm geometry + tween ================= */
let lastArmA = -999, lastLift = -1;
function drawArm() {
  if (Math.abs(arm.angle - lastArmA) < 0.01 && Math.abs(arm.lift - lastLift) < 0.002) return;
  lastArmA = arm.angle; lastLift = arm.lift;
  const a = arm.angle.toFixed(3);
  armRot.setAttribute('transform', 'rotate(' + a + ' 850 150)');
  armShadowRot.setAttribute('transform', 'rotate(' + a + ' 850 150)');
  const s = 6 + arm.lift * 14;
  armShadowOff.setAttribute('transform', 'translate(' + (s * 0.8).toFixed(2) + ' ' + (s * 1.1).toFixed(2) + ')');
  armShadowOff.setAttribute('opacity', (0.5 - arm.lift * 0.18).toFixed(3));
  cueLever.setAttribute('transform', 'rotate(' + (-arm.lift * 38).toFixed(1) + ' 0 4)');
}
let tween = null;
function ease(u) { return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2; }
function tweenArm(to, dur) {
  return new Promise(res => {
    if (reduce) dur = Math.min(dur, 0.12);
    tween = { from: { angle: arm.angle, lift: arm.lift }, to: Object.assign({ angle: arm.angle, lift: arm.lift }, to), t: 0, dur: Math.max(0.01, dur), res };
  });
}
function stepTween(dt) {
  if (!tween) return;
  tween.t += dt;
  const u = Math.min(1, tween.t / tween.dur), e = ease(u);
  arm.angle = tween.from.angle + (tween.to.angle - tween.from.angle) * e;
  arm.lift = tween.from.lift + (tween.to.lift - tween.from.lift) * e;
  if (u >= 1) { const r = tween.res; tween = null; r(); }
}
const wait = s => new Promise(r => setTimeout(r, s * 1000));

/* ================= UI helpers ================= */
function fmt(s) { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
function beatDur(i) {
  const b = BEATS[i];
  if (!b) return 30;
  if (typeof b.duration === 'number' && b.duration > 0) return b.duration;
  return 30;
}
function coverHtml(b, cls) {
  if (b.cover) return '<span class="art">' + SBMedia.coverPicture(b, '', { widths: [128, 256, 480], sizes: '140px', width: 280 }) + '</span>';
  const g = 'gen-' + (hashStr(b.title) % 6);
  return '<span class="art ' + g + '"><span class="t">' + escapeHtml(b.title) + '</span></span>';
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/* ================= catalogue load + render ================= */
async function loadBeats() {
  try {
    const res = await fetch('/api/beats');
    const data = await res.json();
    (data.beats || []).forEach(b => { if (b.published !== false && b.kind === 'beat' && b.preview) BEATS.push(b); });
  } catch (e) { console.error('beats load failed', e); }
  renderSleeves();
  renderTrackList();
  const q = new URLSearchParams(location.search).get('beat');
  const i = q ? BEATS.findIndex(b => b.slug === q || b.id === q) : 0;
  selectBeat(i >= 0 ? i : 0);
  applyBeat();
  // A beat clicked from the parent before beats loaded
  if (pendingPlayBeat) { const id = pendingPlayBeat; pendingPlayBeat = null; playBeatRequest(id); }
}

function renderSleeves() {
  sleevesEl.innerHTML = '';
  if (!BEATS.length) {
    sleevesEl.innerHTML = '<p class="keys" style="margin:0">Nothing on the shelf yet — beats appear here as they\'re finished.</p>';
    return;
  }
  BEATS.forEach((b, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'sleeve';
    btn.setAttribute('aria-pressed', String(i === beatIdx));
    btn.innerHTML = coverHtml(b) + '<span>' + escapeHtml(b.title) + '</span>';
    btn.addEventListener('click', () => changeBeat(i));
    sleevesEl.appendChild(btn);
  });
}

function renderTrackList() {
  tracksEl.innerHTML = '';
  if (!BEATS.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'The shelf is empty.';
    tracksEl.appendChild(li);
    return;
  }
  BEATS.forEach((b, i) => {
    const li = document.createElement('li');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('aria-current', String(i === beatIdx));
    btn.innerHTML = '<span class="num">' + romanize(i) + '</span><span class="ttl">' + escapeHtml(b.title) + '</span>'
      + '<span class="meta">' + [b.bpm ? b.bpm + ' BPM' : '', b.genre || ''].filter(Boolean).join(' · ') + '</span>';
    btn.addEventListener('click', () => gotoBeat(i));
    li.appendChild(btn);
    tracksEl.appendChild(li);
  });
}
function romanize(i) { return ['i.', 'ii.', 'iii.', 'iv.', 'v.', 'vi.', 'vii.', 'viii.', 'ix.', 'x.', 'xi.', 'xii.'][i] || (i + 1) + '.'; }

function applyBeat() {
  const b = BEATS[beatIdx];
  if (!b) return;
  $('npRight').textContent = 'the catalogue · 33⅓';
  $('beatMeta').textContent = (b.mood || b.genre || 'instrumental');
  $('beatTitle').textContent = b.title;
  $('beatCat').textContent = [b.bpm ? b.bpm + ' BPM' : null, b.key ? b.key : null, b.genre || null].filter(Boolean).join(' · ') || 'SAFRON BEATS';
  $('liner').textContent = b.description || 'Lease this instrumental for your project — preview is the tagged MP3; the lease delivers clean WAV, stems and the archive.';
  $('coverT').textContent = b.title;
  const coverImg = $('coverImg');
  const coverSource = $('coverSource');
  if (b.cover) {
    const srcset = SBMedia.coverSrcset(b, [480, 768, 1024]);
    if (srcset) { coverSource.srcset = srcset; coverSource.sizes = '(max-width: 700px) 72vw, 420px'; }
    else coverSource.removeAttribute('srcset');
    coverImg.src = b.cover; coverImg.hidden = false; coverImg.alt = b.title + ' cover art';
  } else { coverSource.removeAttribute('srcset'); coverImg.removeAttribute('src'); coverImg.hidden = true; }
  $('cover').className = 'art' + (b.cover ? '' : ' gen-' + (hashStr(b.title) % 6));
  // vinyl label
  $('labTitle').textContent = b.title.length > 22 ? b.title.slice(0, 21) + '…' : b.title;
  $('labMeta').textContent = (b.mood || b.genre || 'instrumental').slice(0, 30).toUpperCase();
  $('labBpm').textContent = b.bpm ? b.bpm + ' BPM' : '';
  $('labCat').textContent = 'SB · ' + b.slug.slice(0, 6).toUpperCase();
  $('ttitle').textContent = b.title;
  tDur.textContent = fmt(beatDur(beatIdx));
  leaseLink.href = '/?beat=' + encodeURIComponent(b.slug) + '#beat-' + b.slug;
  [...sleevesEl.querySelectorAll('.sleeve')].forEach((s, k) => s.setAttribute('aria-pressed', String(k === beatIdx)));
  [...tracksEl.querySelectorAll('button')].forEach((btn, k) => btn.setAttribute('aria-current', String(k === beatIdx)));
  updateProgress(true);
}

function selectBeat(i) {
  beatIdx = clamp(i, 0, Math.max(0, BEATS.length - 1));
  applyBeat();
}

/* ================= transport ================= */
function setPlayUI(on) {
  $('icoPlay').style.display = on ? 'none' : '';
  $('icoPause').style.display = on ? '' : 'none';
  bPlay.setAttribute('aria-label', on ? 'Pause' : 'Play');
  recHit.setAttribute('aria-label', on ? 'Pause the record' : 'Play the record');
  deckBtn.classList.toggle('on', motorOn);
  amp.classList.toggle('on', on || motorOn);
  led33.setAttribute('fill', motorOn ? '#ffb04a' : '#3a2508');
  emitState();
}

async function play() {
  if (busy || playing || !BEATS.length) return;
  const ok = ensureAudio();
  busy = true; runout = false;
  motorOn = true; setPlayUI(true);
  const b = BEATS[beatIdx];
  if (audioEl.src !== new URL(b.preview, location.href).href) {
    audioEl.src = b.preview;
    // The click explicitly starts loading, but audible playback waits for the needle.
    audioEl.load();
  }
  const frac = audioEl.duration ? (audioEl.currentTime || 0) / audioEl.duration : 0;
  const target = angleForRadius(radiusAt(frac));
  if (Math.abs(arm.angle - target) > 0.5 || arm.lift < 0.5) {
    if (arm.lift < 0.95) await tweenArm({ lift: 1 }, 0.28);
    await tweenArm({ angle: target }, Math.min(1.3, 0.5 + Math.abs(arm.angle - target) / 40));
  }
  await wait(reduce ? 0 : 0.15);
  await tweenArm({ lift: 0 }, 0.42);
  arm.follow = true;
  if (ok && actx) { needleThump(true); }
  try { await audioEl.play(); } catch (e) {
    playing = false; motorOn = false; busy = false; setPlayUI(false);
    $('liner').textContent = 'Preview could not start. Tap play to retry.';
    return;
  }
  playing = true; busy = false;
  setPlayUI(true);
}

async function pause() {
  if (busy || !playing) return;
  busy = true; playing = false; arm.follow = false;
  audioEl.pause();
  if (actx) needleThump(false);
  motorOn = false; setPlayUI(false);
  // real turntable behavior: lifting the cue also returns the arm to its rest
  if (arm.lift < 0.95) await tweenArm({ lift: 1 }, 0.25);
  await tweenArm({ angle: REST }, 0.85);
  await tweenArm({ lift: 0 }, 0.25);
  busy = false;
}
function toggle() { if (playing) pause(); else play(); }

async function toRest() {
  arm.follow = false;
  if (Math.abs(arm.angle - REST) > 0.01) {
    if (arm.lift < 0.95) await tweenArm({ lift: 1 }, 0.25);
    await tweenArm({ angle: REST }, 0.95);
  }
  await tweenArm({ lift: 0 }, 0.25);
}

// Arm rest state machine — used whenever playback stops for any reason.
async function armToRestAnimated() {
  arm.follow = false;
  if (Math.abs(arm.angle - REST) > 0.01 || arm.lift > 0.02) {
    if (arm.lift < 0.95) await tweenArm({ lift: 1 }, 0.25);
    await tweenArm({ angle: REST }, 0.95);
    await tweenArm({ lift: 0 }, 0.25);
  }
}

async function gotoBeat(i) {
  i = (i + BEATS.length) % BEATS.length;
  if (busy || !BEATS.length) return;
  if (playing) {
    busy = true; arm.follow = false;
    audioEl.pause();
    if (actx) needleThump(false);
    await tweenArm({ lift: 1 }, 0.22);
    beatIdx = i; applyBeat();
    audioEl.src = BEATS[beatIdx].preview;
    await tweenArm({ angle: angleForRadius(R_OUT) }, 0.7);
    await tweenArm({ lift: 0 }, 0.35);
    arm.follow = true;
    if (actx) needleThump(true);
    try { await audioEl.play(); } catch (e) {
      playing = false; motorOn = false; setPlayUI(false);
      $('liner').textContent = 'Preview could not start. Tap play to retry.';
    }
    busy = false;
  } else {
    beatIdx = i; applyBeat();
    audioEl.src = BEATS[beatIdx].preview;
    if (arm.lift > 0.5 && Math.abs(arm.angle - REST) > 0.01) { busy = true; await tweenArm({ angle: angleForRadius(R_OUT) }, 0.6); busy = false; }
  }
  emitState();
}

function seekTo(frac) {
  const d = beatDur(beatIdx);
  const t = clamp(frac, 0, 1) * d;
  audioEl.currentTime = Math.min(t, Math.max(0, (audioEl.duration || d) - 0.5));
  runout = false;
  if (playing && actx) needleThump(false);
  updateProgress(true);
}

async function changeBeat(i) {
  if (busy || i === beatIdx || !BEATS.length) return;
  busy = true;
  const was = playing;
  playing = false;
  audioEl.pause();
  if (actx) needleThump(false);
  await toRest();
  motorOn = false; setPlayUI(false);
  specular.classList.add('off');
  const outK = reduce ? [{ opacity: 1 }, { opacity: 0 }]
    : [{ transform: 'translate(0,0) scale(1) rotate(0deg)', opacity: 1 }, { transform: 'translate(0,-2%) scale(1.05) rotate(0deg)', opacity: 1, offset: 0.3 }, { transform: 'translate(118%,-8%) scale(1.06) rotate(35deg)', opacity: 0 }];
  await animate(slot, outK, 850, 'cubic-bezier(.5,0,.8,.45)');
  slot.style.opacity = '0';
  beatIdx = i; applyBeat();
  audioEl.src = BEATS[beatIdx].preview;
  const inK = reduce ? [{ opacity: 0 }, { opacity: 1 }]
    : [{ transform: 'translate(118%,-8%) scale(1.06) rotate(-35deg)', opacity: 0 }, { transform: 'translate(0,-2%) scale(1.05) rotate(0deg)', opacity: 1, offset: 0.72 }, { transform: 'translate(0,0) scale(1) rotate(0deg)', opacity: 1 }];
  const p = animate(slot, inK, 1000, 'cubic-bezier(.2,.65,.3,1)');
  slot.style.opacity = '';
  await p;
  specular.classList.remove('off');
  busy = false;
  if (was) play();
}
function animate(el, frames, ms, easing) {
  return new Promise(res => {
    if (!el.animate) { res(); return; }
    try { const a = el.animate(frames, { duration: reduce ? 250 : ms, easing }); a.onfinish = () => res(); a.oncancel = () => res(); }
    catch (e) { res(); }
  });
}

/* ================= progress ================= */
function updateProgress(force) {
  const d = audioEl.duration || beatDur(beatIdx);
  const u = clamp((audioEl.currentTime || 0) / d, 0, 1);
  fillbar.style.transform = 'scaleX(' + u.toFixed(4) + ')';
  phead.style.transform = 'translateX(' + (u * prog.clientWidth).toFixed(1) + 'px)';
  tEl.textContent = fmt(audioEl.currentTime || 0);
  prog.setAttribute('aria-valuenow', String(Math.round(u * 100)));
  prog.setAttribute('aria-valuetext', fmt(audioEl.currentTime || 0) + ' of ' + fmt(d));
}

/* ================= volume knob ================= */
function setVol(v) {
  vol = clamp(v, 0, 1);
  pointer.style.transform = 'rotate(' + (-135 + vol * 270).toFixed(1) + 'deg)';
  knob.setAttribute('aria-valuenow', String(Math.round(vol * 100)));
  knob.setAttribute('aria-valuetext', Math.round(vol * 100) + ' percent');
  applyVolume();
}
let kd = null;
knob.addEventListener('pointerdown', e => { kd = { y: e.clientY, x: e.clientX, v: vol }; try { knob.setPointerCapture(e.pointerId); } catch (_) {} knob.style.cursor = 'grabbing'; e.preventDefault(); });
knob.addEventListener('pointermove', e => { if (!kd) return; setVol(kd.v + ((kd.y - e.clientY) + (e.clientX - kd.x)) / 220); });
const kEnd = () => { kd = null; knob.style.cursor = ''; };
knob.addEventListener('pointerup', kEnd); knob.addEventListener('pointercancel', kEnd);
knob.addEventListener('wheel', e => { e.preventDefault(); setVol(vol - Math.sign(e.deltaY) * 0.04); }, { passive: false });
knob.addEventListener('keydown', e => {
  const m = { ArrowUp: 0.05, ArrowRight: 0.05, ArrowDown: -0.05, ArrowLeft: -0.05, PageUp: 0.2, PageDown: -0.2 };
  if (e.key in m) { setVol(vol + m[e.key]); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'Home') { setVol(0); e.preventDefault(); } else if (e.key === 'End') { setVol(1); e.preventDefault(); }
});
function setMute(m) { muted = m; muteBtn.setAttribute('aria-pressed', String(m)); applyVolume(); }
muteBtn.addEventListener('click', () => setMute(!muted));

/* ================= wiring ================= */
bPlay.addEventListener('click', toggle);
recHit.addEventListener('click', toggle);
deckBtn.addEventListener('click', toggle);
bNext.addEventListener('click', () => gotoBeat(beatIdx + 1));
bPrev.addEventListener('click', () => gotoBeat((audioEl.currentTime || 0) > 5 ? beatIdx : beatIdx - 1));
let pd = false;
const progAt = e => { const r = prog.getBoundingClientRect(); return (e.clientX - r.left) / Math.max(1, r.width); };
prog.addEventListener('pointerdown', e => { if (busy) return; pd = true; try { prog.setPointerCapture(e.pointerId); } catch (_) {} seekPreview(progAt(e)); });
prog.addEventListener('pointermove', e => { if (pd) seekPreview(progAt(e)); });
prog.addEventListener('pointerup', e => { if (!pd) return; pd = false; seekTo(progAt(e)); });
prog.addEventListener('pointercancel', () => { pd = false; });
function seekPreview(u) {
  u = clamp(u, 0, 1);
  fillbar.style.transform = 'scaleX(' + u.toFixed(4) + ')';
  phead.style.transform = 'translateX(' + (u * prog.clientWidth).toFixed(1) + 'px)';
  tEl.textContent = fmt(u * beatDur(beatIdx));
}
prog.addEventListener('keydown', e => {
  const d = beatDur(beatIdx);
  if (e.key === 'ArrowRight') { seekTo(((audioEl.currentTime || 0) + 10) / d); e.preventDefault(); e.stopPropagation(); }
  else if (e.key === 'ArrowLeft') { seekTo(((audioEl.currentTime || 0) - 10) / d); e.preventDefault(); e.stopPropagation(); }
});
document.addEventListener('keydown', e => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'INPUT') return;
  switch (e.key) {
    case ' ': if (tag === 'BUTTON') return; e.preventDefault(); toggle(); break;
    case 'n': case 'N': gotoBeat(beatIdx + 1); break;
    case 'p': case 'P': gotoBeat((audioEl.currentTime || 0) > 5 ? beatIdx : beatIdx - 1); break;
    case 'ArrowRight': seekTo(((audioEl.currentTime || 0) + 10) / beatDur(beatIdx)); break;
    case 'ArrowLeft': seekTo(((audioEl.currentTime || 0) - 10) / beatDur(beatIdx)); break;
    case 'ArrowUp': e.preventDefault(); setVol(vol + 0.05); break;
    case 'ArrowDown': e.preventDefault(); setVol(vol - 0.05); break;
    case 'm': case 'M': setMute(!muted); break;
    default: return;
  }
});

audioEl.addEventListener('play', () => {
  playing = true; motorOn = true; setPlayUI(true);
});
audioEl.addEventListener('playing', () => {
  if (BEATS[beatIdx]) SBMedia.recordPlay(BEATS[beatIdx].id);
});
audioEl.addEventListener('pause', () => {
  if (busy) return;
  playing = false; motorOn = false; setPlayUI(false);
});
audioEl.addEventListener('error', () => {
  playing = false; motorOn = false; busy = false; setPlayUI(false);
  $('liner').textContent = 'Preview could not be loaded. Tap play to retry.';
});
audioEl.addEventListener('ended', async () => {
  playing = false;
  motorOn = false; setPlayUI(false);
  // needle lifts off at the run-out groove and the arm swings back to its rest
  if (actx) needleThump(false);
  await armToRestAnimated();
});

/* ================= frame loop ================= */
const VU = { l: { a: -50, v: 0, pk: 0 }, r: { a: -50, v: 0, pk: 0 } };
function rmsOf(buf) { let s = 0; for (let i = 0; i < buf.length; i += 2) s += buf[i] * buf[i]; return Math.sqrt(s / (buf.length / 2)); }
function vuAngle(rms) {
  if (rms < 1e-5) return -50;
  const vu = 20 * Math.log10(rms) + 17;
  const pct = Math.pow(10, vu / 20);
  return -50 + Math.min(1.04, pct / 1.413) * 100;
}
function stepNeedle(n, target, dt) {
  const acc = 190 * (target - n.a) - 23 * n.v;
  n.v += acc * dt; n.a += n.v * dt;
  if (n.a < -52) { n.a = -52; n.v = 0; }
  if (n.a > 53) { n.a = 53; n.v = -n.v * 0.3; }
}
let lastL = 999, lastR = 999;
function drawMeters(dt) {
  let tl = -50, tr = -50;
  if (actx && playing) {
    anL.getFloatTimeDomainData(bufL); anR.getFloatTimeDomainData(bufR);
    tl = vuAngle(rmsOf(bufL)); tr = vuAngle(rmsOf(bufR));
  }
  stepNeedle(VU.l, tl, dt); stepNeedle(VU.r, tr, dt);
  if (Math.abs(VU.l.a - lastL) > 0.05) { lastL = VU.l.a; ndL.setAttribute('transform', 'rotate(' + VU.l.a.toFixed(2) + ' 100 128)'); }
  if (Math.abs(VU.r.a - lastR) > 0.05) { lastR = VU.r.a; ndR.setAttribute('transform', 'rotate(' + VU.r.a.toFixed(2) + ' 100 128)'); }
  VU.l.pk = VU.l.a > 30 ? 1 : Math.max(0, VU.l.pk - dt * 3);
  VU.r.pk = VU.r.a > 30 ? 1 : Math.max(0, VU.r.pk - dt * 3);
  pkL.setAttribute('fill', VU.l.pk > 0.05 ? 'rgb(' + Math.round(74 + 181 * VU.l.pk) + ',40,30)' : '#4a1410');
  pkR.setAttribute('fill', VU.r.pk > 0.05 ? 'rgb(' + Math.round(74 + 181 * VU.r.pk) + ',40,30)' : '#4a1410');
}

let last = performance.now(), raf = 0;
function frame(now) {
  raf = requestAnimationFrame(frame);
  let dt = (now - last) / 1000; last = now;
  if (!(dt > 0)) dt = 0; if (dt > 0.1) dt = 0.1;

  // motor: 33⅓ rpm = 200°/s with platter inertia
  const target = motorOn ? 200 : 0;
  omega += (target - omega) * Math.min(1, dt * (motorOn ? 1.9 : 0.9));
  if (!motorOn && omega < 0.4) omega = 0;
  spin = (spin + omega * dt) % 360;
  const tr = 'rotate(' + spin.toFixed(2) + 'deg)';
  record.style.transform = tr; strobe.style.transform = tr;

  if (playing) {
    updateProgress(false);
    // groove tracking: needle follows playback position outward→inward
    if (arm.follow && !tween && audioEl.duration) {
      const ta = angleForRadius(radiusAt((audioEl.currentTime || 0) / audioEl.duration));
      arm.angle += (ta - arm.angle) * Math.min(1, dt * 5);
    }
  }
  stepTween(dt);
  drawArm();
  drawMeters(dt);
  if (!pd) updateProgress(false);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { cancelAnimationFrame(raf); raf = 0; }
  else if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
});

window.addEventListener('resize', () => { updateProgress(true); });
setVol(vol);
setPlayUI(false);
drawArm();
// Metadata and cover art may render, but audio is fetched only after an explicit play.
loadBeats();
raf = requestAnimationFrame(frame);

/* ================= playlist toggle ================= */
// The playlist (right-hand panel) is hidden by default; the button pops it out.
const playlistBtn = $('playlistBtn');
const playlistLabel = playlistBtn ? playlistBtn.querySelector('.sr') : null;
function setPlaylistOpen(open) {
  document.documentElement.classList.toggle('playlist-hidden', !open);
  if (playlistBtn) playlistBtn.setAttribute('aria-expanded', String(open));
  if (playlistLabel) playlistLabel.textContent = open ? 'Hide the playlist' : 'Show the playlist';
  reportEmbedHeight();
}
if (playlistBtn) {
  playlistBtn.addEventListener('click', () => {
    setPlaylistOpen(document.documentElement.classList.contains('playlist-hidden'));
  });
}

/* ================= embed height report ================= */
// When embedded (?embed=1), tell the parent page how tall the room is so it can size the iframe.
function reportEmbedHeight() {
  if (!document.documentElement.classList.contains('embed')) return;
  const h = document.querySelector('.room').scrollHeight;
  try { parent.postMessage({ type: 'hifiwalnut:height', height: h }, location.origin); } catch (e) {}
}
if (document.documentElement.classList.contains('embed')) {
  reportEmbedHeight();
  // re-report after beats load (playlist height changes) and periodically as layout settles
  setTimeout(reportEmbedHeight, 600);
  setTimeout(reportEmbedHeight, 1600);
  window.addEventListener('resize', reportEmbedHeight);
}

/* ================= floating dust (EffectCraft) ================= */
// The drift is rendered with EffectCraft (public/assets/dust.webm, source: dust-animation.ecproj).
// Tiny CSS motes are the fallback when the WebM can't play. Skipped when the user prefers reduced motion.
function buildDust() {
  if (reduce) return;
  const field = document.createElement('div');
  field.className = 'dust-field';
  field.setAttribute('aria-hidden', 'true');
  const N = 34;
  for (let i = 0; i < N; i++) {
    const d = document.createElement('i');
    const size = 1.1 + Math.random() * 2.1;
    const left = Math.random() * 100;
    const top = 18 + Math.random() * 82;
    const dur = 16 + Math.random() * 26;
    const delay = -Math.random() * dur;
    const glow = 0.35 + Math.random() * 0.65;
    d.style.cssText = 'left:' + left.toFixed(2) + '%;top:' + top.toFixed(2) + '%;width:' + size.toFixed(1) + 'px;height:' + size.toFixed(1) + 'px;opacity:' + glow.toFixed(2) + ';animation-duration:' + dur.toFixed(1) + 's;animation-delay:' + delay.toFixed(1) + 's';
    field.appendChild(d);
  }
  document.body.appendChild(field);
}
const dustVideo = document.getElementById('dustField');
if (reduce) {
  if (dustVideo) dustVideo.remove();
} else if (dustVideo) {
  dustVideo.addEventListener('error', () => {
    dustVideo.remove();
    buildDust(); // CSS mote fallback
  }, { once: true });
} else {
  buildDust();
}
})();
