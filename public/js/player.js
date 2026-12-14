/* Hi-Fi Walnut — private listening room player */
'use strict';

/* ---------- constants ---------- */
const W = 880, H = 1180;
const PLINTH = { x: 40, y: 30, w: 800, h: 730, r: 26 };
const CX = 420, CY = 395;
const PLATTER_R = 265, RECORD_R = 240, LABEL_R = 80, GROOVE_IN = 95;
const PIVOT = { x: 750, y: 95 };
const ARM_LEN = 340;
const R_OUT = 232, R_IN = 100;
const REST_POST = { x: 800, y: 430 };
const RPM = 33.333;
const GAP_S = 1.2;
const AMP = { x: 40, y: 790, w: 800, h: 360 };
const KNOB = { x: 690, y: 970, r: 52 };

const PALETTES = [
  ['#d9c8a4', '#2a2118'],
  ['#c2b8a3', '#221d17'],
  ['#c9a37e', '#2a1d13'],
  ['#9fa6ad', '#1b2026'],
  ['#a83240', '#16070a'],
  ['#8f9f8a', '#1c241c'],
];

/* ---------- state ---------- */
const BEATS = [];
const loadedDur = {};
let currentIndex = -1;
let mode = 'single';
let isPlaying = false;
let spinning = false;
let inGap = false;
let gapElapsed = 0;
let volume = 0.85;
let recordAngle = 0;
let lastFrame = 0;
let pendingStart = -1;

const arm = {
  state: 'rest',
  phase: 0,
  phi: 0,
  phiFrom: 0, phiTo: 0,
  lift: 0,
  r: R_OUT,
};

let audioCtx = null, srcNode = null, gainNode = null, splitter = null;
let analyserL = null, analyserR = null;
const vu = [0, 0];
const audioEl = document.getElementById('audioEl');
const deck = document.getElementById('deck');
const ctx = deck.getContext('2d');
const linerArt = document.getElementById('linerArt');

/* ---------- utils ---------- */
function hashStr(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function easeInOut(t) { return t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; }
function estDur(b) {
  const d = b.duration;
  if (typeof d === 'number' && d > 0) return d;
  if (typeof d === 'string' && /^\d{1,2}:\d{2}$/.test(d)) {
    const p = d.split(':'); return Number(p[0]) * 60 + Number(p[1]);
  }
  return 32;
}

/* ---------- data ---------- */
async function loadBeats() {
  try {
    const res = await fetch('/api/beats');
    const data = await res.json();
    (data.beats || []).forEach((b) => {
      if (b.published && b.kind === 'beat' && b.preview) BEATS.push(b);
    });
  } catch (e) { console.error('beats load failed', e); }
  renderPlaylist();
  const q = new URLSearchParams(location.search).get('beat');
  if (q) {
    const i = BEATS.findIndex((b) => b.slug === q || b.id === q);
    if (i >= 0) selectTrack(i);
  }
}

function renderPlaylist() {
  const list = document.getElementById('playlist');
  const empty = document.getElementById('playlistEmpty');
  list.innerHTML = '';
  if (!BEATS.length) { empty.hidden = false; return; }
  BEATS.forEach((b, i) => {
    const row = document.createElement('div');
    row.className = 'track-row';
    const num = document.createElement('span');
    num.className = 'tr-num'; num.textContent = String(i + 1);
    const title = document.createElement('span');
    title.className = 'tr-title'; title.textContent = b.title;
    const meta = document.createElement('span');
    meta.className = 'tr-meta';
    meta.textContent = [b.bpm ? b.bpm + ' BPM' : '', b.genre || ''].filter(Boolean).join(' · ');
    const play = document.createElement('span');
    play.className = 'tr-play'; play.textContent = '▶';
    row.append(num, title, meta, play);
    row.addEventListener('click', () => playTrack(i, false));
    list.appendChild(row);
  });
}

function markCurrent() {
  document.querySelectorAll('.track-row').forEach((row, i) => {
    row.classList.toggle('current', i === currentIndex);
  });
}

/* ---------- liner card ---------- */
function selectTrack(i) {
  currentIndex = i;
  markCurrent();
  updateLiner(BEATS[i]);
}

function updateLiner(b) {
  document.getElementById('linerTitle').textContent = b.title;
  const meta = [b.bpm ? b.bpm + ' BPM' : null, b.key ? 'Key ' + b.key : null, b.mood || b.genre || null].filter(Boolean).join('  ·  ');
  document.getElementById('linerMeta').textContent = meta || 'Underground hip hop instrumental';
  drawLinerArt(b);
}

function drawLinerArt(b) {
  const c = linerArt.getContext('2d');
  const rnd = mulberry32(hashStr(b.title));
  const pal = PALETTES[hashStr(b.title) % PALETTES.length];
  const w = linerArt.width, h = linerArt.height;
  const g = c.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, pal[1]);
  g.addColorStop(1, '#0d0a08');
  c.fillStyle = g; c.fillRect(0, 0, w, h);
  for (let i = 0; i < 4; i++) {
    c.beginPath();
    c.arc(w * (0.3 + rnd() * 0.4), h * (0.3 + rnd() * 0.4), 30 + rnd() * 90, 0, Math.PI * 2);
    c.strokeStyle = pal[0];
    c.globalAlpha = 0.14 + rnd() * 0.16;
    c.lineWidth = 1.5 + rnd() * 4;
    c.stroke();
  }
  c.globalAlpha = 0.85;
  c.beginPath();
  const amp = 16 + rnd() * 22, freq = 2 + rnd() * 3, ph = rnd() * 6;
  for (let x = 0; x <= w; x += 3) {
    const y = h * 0.55 + Math.sin((x / w) * Math.PI * freq + ph) * amp * Math.sin((x / w) * Math.PI);
    if (x === 0) c.moveTo(x, y); else c.lineTo(x, y);
  }
  c.strokeStyle = pal[0]; c.lineWidth = 2; c.stroke();
  c.globalAlpha = 0.9;
  c.fillStyle = pal[0];
  c.font = '600 13px Georgia, serif';
  c.fillText('SAFRON BEATS', 14, h - 16);
  c.globalAlpha = 0.5;
  c.fillRect(w - 26, 14, 12, 2); c.fillRect(w - 16, 14, 2, 12);
  c.globalAlpha = 1;
}

/* ---------- audio graph ---------- */
function ensureAudio() {
  if (audioCtx) return;
  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  srcNode = audioCtx.createMediaElementSource(audioEl);
  gainNode = audioCtx.createGain();
  gainNode.gain.value = volume;
  srcNode.connect(gainNode);
  gainNode.connect(audioCtx.destination);
  splitter = audioCtx.createChannelSplitter(2);
  gainNode.connect(splitter);
  const silent = audioCtx.createGain();
  silent.gain.value = 0;
  silent.connect(audioCtx.destination);
  analyserL = audioCtx.createAnalyser(); analyserL.fftSize = 256;
  analyserR = audioCtx.createAnalyser(); analyserR.fftSize = 256;
  splitter.connect(analyserL, 0); analyserL.connect(silent);
  splitter.connect(analyserR, 1); analyserR.connect(silent);
}

function needleThump() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  const osc = audioCtx.createOscillator();
  const og = audioCtx.createGain();
  osc.frequency.value = 68;
  og.gain.setValueAtTime(0.5, t);
  og.gain.exponentialRampToValueAtTime(0.001, t + 0.14);
  osc.connect(og); og.connect(gainNode);
  osc.start(t); osc.stop(t + 0.16);
  const len = Math.floor(audioCtx.sampleRate * 0.07);
  const buf = audioCtx.createBuffer(1, len, audioCtx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / len);
  const ns = audioCtx.createBufferSource(); ns.buffer = buf;
  const lp = audioCtx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 420;
  const ng = audioCtx.createGain(); ng.gain.value = 0.35;
  ns.connect(lp); lp.connect(ng); ng.connect(gainNode);
  ns.start(t);
}

/* ---------- playlist timeline ---------- */
function durations() {
  return BEATS.map((b, i) => loadedDur[i] || estDur(b));
}
function timelineTotal() {
  const d = durations();
  return d.reduce((a, b) => a + b, 0) + GAP_S * Math.max(0, d.length - 1);
}
function playlistPos() {
  if (currentIndex < 0) return 0;
  const d = durations();
  let p = 0;
  for (let i = 0; i < currentIndex; i++) p += d[i] + GAP_S;
  return p + (audioEl.currentTime || 0) + (inGap ? gapElapsed : 0);
}
function radiusForProgress(p) {
  const T = Math.max(1, timelineTotal());
  return clamp(R_OUT - (p / T) * (R_OUT - R_IN), R_IN, R_OUT);
}

/* ---------- playback flow ---------- */
function playTrack(i, sequence) {
  const b = BEATS[i];
  if (!b || !b.preview) return;
  ensureAudio();
  if (audioCtx.state === 'suspended') audioCtx.resume();
  currentIndex = i;
  markCurrent();
  updateLiner(b);
  const startR = (mode === 'all' && sequence) ? arm.r : R_OUT;
  if (sequence && inGap) {
    // needle stays in the groove through the silent band
    inGap = false;
    audioEl.src = b.preview;
    audioEl.play().catch(() => {});
    isPlaying = true; spinning = true;
    arm.state = 'play';
    return;
  }
  arm.phiFrom = arm.phi;
  arm.phiTo = armAngleForRadius(startR);
  arm.state = 'lift'; arm.phase = 0;
  arm.r = startR;
  pendingStart = i;
}

audioEl.addEventListener('loadedmetadata', () => {
  if (currentIndex >= 0) loadedDur[currentIndex] = audioEl.duration;
});

audioEl.addEventListener('ended', () => {
  isPlaying = false;
  if (mode === 'all' && currentIndex < BEATS.length - 1) {
    inGap = true;
    gapElapsed = 0;
    setTimeout(() => {
      if (mode === 'all' && inGap) playTrack(currentIndex + 1, true);
    }, GAP_S * 1000);
  } else {
    // end of the side — lift off and return to rest
    arm.phiFrom = arm.phi;
    arm.phiTo = restAngle();
    arm.state = 'return'; arm.phase = 0;
    spinning = false;
  }
});

/* ---------- VU meters ---------- */
const tdL = new Uint8Array(256), tdR = new Uint8Array(256);
function rms(td) {
  let s = 0;
  for (let i = 0; i < td.length; i++) { const v = (td[i] - 128) / 128; s += v * v; }
  return Math.sqrt(s / td.length);
}
function updateVU() {
  if (analyserL && (isPlaying || inGap)) {
    analyserL.getByteTimeDomainData(tdL);
    analyserR.getByteTimeDomainData(tdR);
    const tL = clamp(rms(tdL) * 3.4, 0, 1);
    const tR = clamp(rms(tdR) * 3.4, 0, 1);
    vu[0] += (tL - vu[0]) * (tL > vu[0] ? 0.4 : 0.07);
    vu[1] += (tR - vu[1]) * (tR > vu[1] ? 0.4 : 0.07);
  } else {
    vu[0] *= 0.94; vu[1] *= 0.94;
  }
}

/* ===========================================================================
 * Part 3 — arm geometry, scene rendering, animation loop, wiring
 * (completed by Poindexter, picking up from My Dude's chunk plan)
 * =========================================================================== */

/* ---------- arm geometry ----------
 * The stylus must sit on the groove circle of radius r around the platter
 * center C while staying ARM_LEN away from the pivot P. Solve for the arm
 * angle: let d = P - C. |S - P| = ARM_LEN with S = C + r*u, |u| = 1 gives
 *   u·d = (r² + |d|² − ARM_LEN²) / (2r).
 * Pick the branch whose stylus is nearer the top of the platter.
 */
const D_PX = PIVOT.x - CX, D_PY = PIVOT.y - CY;          // P - C
const D_LEN = Math.hypot(D_PX, D_PY);                     // ≈ 446
function stylusForRadius(r) {
  const dot = (r * r + D_LEN * D_LEN - ARM_LEN * ARM_LEN) / (2 * r);
  const cosT = clamp(dot / D_LEN, -1, 1);
  const theta = Math.acos(cosT);                          // angle between u and d
  const dAng = Math.atan2(D_PY, D_PX);
  // two candidates: dAng ± theta; prefer the one pointing "up" (smaller y)
  const a1 = dAng + theta, a2 = dAng - theta;
  const s1 = { x: CX + r * Math.cos(a1), y: CY + r * Math.sin(a1) };
  const s2 = { x: CX + r * Math.cos(a2), y: CY + r * Math.sin(a2) };
  return s1.y <= s2.y ? s1 : s2;
}
function armAngleForRadius(r) {
  const s = stylusForRadius(r);
  return Math.atan2(s.y - PIVOT.y, s.x - PIVOT.x);
}
function restAngle() {
  return Math.atan2(REST_POST.y - PIVOT.y, REST_POST.x - PIVOT.x);
}
function stylusAt(phi) {
  return { x: PIVOT.x + ARM_LEN * Math.cos(phi), y: PIVOT.y + ARM_LEN * Math.sin(phi) };
}

/* ---------- scene rendering ---------- */
function roundRect(c, x, y, w, h, r) {
  c.beginPath();
  c.moveTo(x + r, y);
  c.arcTo(x + w, y, x + w, y + h, r);
  c.arcTo(x + w, y + h, x, y + h, r);
  c.arcTo(x, y + h, x, y, r);
  c.arcTo(x, y, x + w, y, r);
  c.closePath();
}

function drawPlinth() {
  // deep green felt backdrop glow (page handles body color; add lamp warmth)
  const lamp = ctx.createRadialGradient(CX, CY - 60, 60, CX, CY, 640);
  lamp.addColorStop(0, 'rgba(255,196,120,0.10)');
  lamp.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = lamp; ctx.fillRect(0, 0, W, H);

  // walnut plinth
  const wg = ctx.createLinearGradient(PLINTH.x, PLINTH.y, PLINTH.x + PLINTH.w, PLINTH.y + PLINTH.h);
  wg.addColorStop(0, '#4a2e1c');
  wg.addColorStop(0.5, '#3a2415');
  wg.addColorStop(1, '#2b1a0e');
  ctx.fillStyle = wg;
  roundRect(ctx, PLINTH.x, PLINTH.y, PLINTH.w, PLINTH.h, PLINTH.r);
  ctx.fill();
  // wood grain streaks
  ctx.save();
  roundRect(ctx, PLINTH.x, PLINTH.y, PLINTH.w, PLINTH.h, PLINTH.r);
  ctx.clip();
  const rnd = mulberry32(9187);
  ctx.globalAlpha = 0.10;
  for (let i = 0; i < 46; i++) {
    const y = PLINTH.y + rnd() * PLINTH.h;
    ctx.strokeStyle = rnd() > 0.5 ? '#1d1209' : '#5c3a24';
    ctx.lineWidth = 0.6 + rnd() * 1.6;
    ctx.beginPath();
    ctx.moveTo(PLINTH.x, y);
    ctx.bezierCurveTo(PLINTH.x + 200, y + (rnd() - 0.5) * 10, PLINTH.x + 500, y + (rnd() - 0.5) * 14, PLINTH.x + PLINTH.w, y + (rnd() - 0.5) * 8);
    ctx.stroke();
  }
  ctx.restore();
  ctx.globalAlpha = 1;
  // brass edge
  ctx.strokeStyle = 'rgba(214,178,116,0.35)';
  ctx.lineWidth = 2;
  roundRect(ctx, PLINTH.x, PLINTH.y, PLINTH.w, PLINTH.h, PLINTH.r);
  ctx.stroke();
}

function drawPlatterAndRecord() {
  // platter
  ctx.beginPath();
  ctx.arc(CX, CY, PLATTER_R, 0, Math.PI * 2);
  const pg = ctx.createRadialGradient(CX, CY, 40, CX, CY, PLATTER_R);
  pg.addColorStop(0, '#2e2e34');
  pg.addColorStop(1, '#18181c');
  ctx.fillStyle = pg; ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.6)'; ctx.lineWidth = 3; ctx.stroke();

  // vinyl record (rotates)
  ctx.save();
  ctx.translate(CX, CY);
  ctx.rotate(recordAngle);
  ctx.beginPath();
  ctx.arc(0, 0, RECORD_R, 0, Math.PI * 2);
  const vg = ctx.createRadialGradient(0, 0, LABEL_R, 0, 0, RECORD_R);
  vg.addColorStop(0, '#101014');
  vg.addColorStop(0.75, '#0c0c10');
  vg.addColorStop(1, '#08080b');
  ctx.fillStyle = vg; ctx.fill();
  // sheen wedge (rotates with the record)
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.arc(0, 0, RECORD_R, -0.9, -0.4);
  ctx.closePath();
  ctx.fillStyle = 'rgba(255,255,255,0.045)';
  ctx.fill();
  // grooves
  ctx.strokeStyle = 'rgba(255,255,255,0.05)';
  for (let r = GROOVE_IN; r <= RECORD_R - 12; r += 7) {
    ctx.beginPath(); ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.lineWidth = 0.7; ctx.stroke();
  }
  // lead-in / lead-out bands
  ctx.strokeStyle = 'rgba(255,255,255,0.10)';
  ctx.beginPath(); ctx.arc(0, 0, R_OUT + 4, 0, Math.PI * 2); ctx.lineWidth = 1.4; ctx.stroke();
  ctx.beginPath(); ctx.arc(0, 0, R_IN - 4, 0, Math.PI * 2); ctx.stroke();
  // label
  ctx.beginPath(); ctx.arc(0, 0, LABEL_R, 0, Math.PI * 2);
  const cur = BEATS[currentIndex];
  const pal = cur ? PALETTES[hashStr(cur.title) % PALETTES.length] : ['#d9c8a4', '#2a2118'];
  const lg = ctx.createRadialGradient(-14, -14, 8, 0, 0, LABEL_R);
  lg.addColorStop(0, pal[0]);
  lg.addColorStop(1, pal[1]);
  ctx.fillStyle = lg; ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.45)'; ctx.lineWidth = 2; ctx.stroke();
  ctx.fillStyle = pal[1];
  ctx.font = '700 15px Georgia, serif';
  ctx.textAlign = 'center';
  ctx.fillText(cur ? cur.title.slice(0, 14) : 'SAFRON', 0, -6);
  ctx.font = '10px Courier New, monospace';
  ctx.fillText(cur ? (cur.bpm ? cur.bpm + ' BPM' : '') : '33⅓ RPM', 0, 14);
  ctx.fillText('SB · 33⅓', 0, 30);
  ctx.textAlign = 'start';
  // spindle hole
  ctx.beginPath(); ctx.arc(0, 0, 5, 0, Math.PI * 2);
  ctx.fillStyle = '#0a0a0c'; ctx.fill();
  ctx.restore();
}

function drawTonearm() {
  const phi = arm.phi;
  const lift = arm.lift;
  const tip = stylusAt(phi);
  // shadow
  ctx.save();
  ctx.globalAlpha = 0.28;
  ctx.strokeStyle = '#000';
  ctx.lineWidth = 9;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(PIVOT.x + 6, PIVOT.y + 10 + lift * 4);
  ctx.lineTo(tip.x + 6, tip.y + 10 + lift * 4);
  ctx.stroke();
  ctx.restore();

  // arm tube
  const ag = ctx.createLinearGradient(PIVOT.x, PIVOT.y, tip.x, tip.y);
  ag.addColorStop(0, '#cfc6b8');
  ag.addColorStop(1, '#9d9488');
  ctx.strokeStyle = ag;
  ctx.lineWidth = 9;
  ctx.lineCap = 'round';
  ctx.beginPath();
  ctx.moveTo(PIVOT.x, PIVOT.y - lift * 5);
  ctx.lineTo(tip.x, tip.y - lift * 5);
  ctx.stroke();
  // headshell
  ctx.save();
  ctx.translate(tip.x, tip.y - lift * 5);
  ctx.rotate(phi);
  ctx.fillStyle = '#b7ad9e';
  roundRect(ctx, -8, -9, 26, 18, 4);
  ctx.fill();
  ctx.fillStyle = '#2c2620';
  ctx.fillRect(14, -2, 8, 4);   // stylus housing
  ctx.restore();
  // counterweight at pivot
  ctx.beginPath();
  ctx.arc(PIVOT.x, PIVOT.y - lift * 5, 13, 0, Math.PI * 2);
  const cg = ctx.createRadialGradient(PIVOT.x - 4, PIVOT.y - lift * 5 - 4, 2, PIVOT.x, PIVOT.y - lift * 5, 13);
  cg.addColorStop(0, '#d8d0c2');
  cg.addColorStop(1, '#6d6459');
  ctx.fillStyle = cg; ctx.fill();
  // pivot base
  ctx.beginPath();
  ctx.arc(PIVOT.x, PIVOT.y, 9, 0, Math.PI * 2);
  ctx.fillStyle = '#26201a'; ctx.fill();
}

function drawRestPost() {
  ctx.beginPath();
  ctx.arc(REST_POST.x, REST_POST.y, 8, 0, Math.PI * 2);
  ctx.fillStyle = '#3b3128'; ctx.fill();
  ctx.strokeStyle = 'rgba(214,178,116,0.4)'; ctx.lineWidth = 1.5; ctx.stroke();
}

function drawAmp() {
  // walnut amp chassis
  const ag = ctx.createLinearGradient(AMP.x, AMP.y, AMP.x, AMP.y + AMP.h);
  ag.addColorStop(0, '#43291a');
  ag.addColorStop(1, '#2a1a0f');
  ctx.fillStyle = ag;
  roundRect(ctx, AMP.x, AMP.y, AMP.w, AMP.h, 18);
  ctx.fill();
  ctx.strokeStyle = 'rgba(214,178,116,0.3)'; ctx.lineWidth = 2;
  roundRect(ctx, AMP.x, AMP.y, AMP.w, AMP.h, 18);
  ctx.stroke();

  // cream VU meter window
  const mx = AMP.x + 40, my = AMP.y + 44, mw = 400, mh = 190;
  ctx.fillStyle = '#e8dfc8';
  roundRect(ctx, mx, my, mw, mh, 10);
  ctx.fill();
  ctx.strokeStyle = 'rgba(0,0,0,0.5)'; ctx.lineWidth = 2; ctx.stroke();
  // meter scale
  ctx.strokeStyle = '#6a5d43';
  ctx.lineWidth = 1.4;
  ctx.beginPath(); ctx.moveTo(mx + 30, my + 150); ctx.quadraticCurveTo(mx + mw / 2, my + 34, mx + mw - 30, my + 150); ctx.stroke();
  // ticks
  for (let i = 0; i <= 10; i++) {
    const t = i / 10;
    const x = mx + 30 + (mw - 60) * t;
    const y = my + 150 - Math.sin(t * Math.PI) * 116;
    ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + (i % 5 === 0 ? 0 : 0), y + (i % 5 === 0 ? 0 : 0));
    ctx.stroke();
  }
  // needle arcs for L/R (two needles, cream meter reads stereo)
  const drawNeedle = (level, color) => {
    const ang = (-0.62 + clamp(level, 0, 1) * 1.24);
    ctx.save();
    ctx.translate(mx + mw / 2, my + 168);
    ctx.rotate(ang);
    ctx.strokeStyle = color;
    ctx.lineWidth = 2.2;
    ctx.beginPath(); ctx.moveTo(0, 0); ctx.lineTo(0, -128); ctx.stroke();
    ctx.restore();
  };
  drawNeedle(vu[0], '#7a2c33');
  drawNeedle(vu[1], '#31465a');
  ctx.fillStyle = '#4c4234';
  ctx.font = '600 12px Georgia, serif';
  ctx.fillText('VU', mx + mw / 2 - 12, my + 26);
  ctx.font = '10px Courier New, monospace';
  ctx.fillText('L', mx + 34, my + 168);
  ctx.fillText('R', mx + mw - 40, my + 168);

  // brand plate
  ctx.fillStyle = 'rgba(232,213,196,0.8)';
  ctx.font = '700 13px Georgia, serif';
  ctx.fillText('WALTON · SB-33', AMP.x + 34, AMP.y + AMP.h - 26);

  // volume knob
  ctx.beginPath();
  ctx.arc(KNOB.x, KNOB.y, KNOB.r, 0, Math.PI * 2);
  const kg = ctx.createRadialGradient(KNOB.x - 14, KNOB.y - 14, 6, KNOB.x, KNOB.y, KNOB.r);
  kg.addColorStop(0, '#211712');
  kg.addColorStop(1, '#0d0a08');
  ctx.fillStyle = kg; ctx.fill();
  ctx.strokeStyle = 'rgba(214,178,116,0.5)'; ctx.lineWidth = 2; ctx.stroke();
  // knob pointer
  const kAng = (-2.35 + volume * 2.85);
  ctx.strokeStyle = '#e8d5c4';
  ctx.lineWidth = 3;
  ctx.beginPath();
  ctx.moveTo(KNOB.x, KNOB.y);
  ctx.lineTo(KNOB.x + Math.cos(kAng) * (KNOB.r - 10), KNOB.y + Math.sin(kAng) * (KNOB.r - 10));
  ctx.stroke();
  // knob label
  ctx.fillStyle = 'rgba(232,213,196,0.65)';
  ctx.font = '10px Courier New, monospace';
  ctx.fillText('VOLUME', KNOB.x - 34, KNOB.y + KNOB.r + 20);
}

function drawDeck() {
  ctx.clearRect(0, 0, W, H);
  drawPlinth();
  drawPlatterAndRecord();
  drawRestPost();
  drawTonearm();
  drawAmp();
}

/* ---------- animation loop ---------- */
const LIFT_T = 0.9;    // seconds for lift/return transition
const SWING_T = 1.4;   // seconds for swing to groove

function tick(ts) {
  const dt = Math.min(0.05, (ts - lastFrame) / 1000 || 0.016);
  lastFrame = ts;

  // record spin
  if (spinning || isPlaying) {
    recordAngle += (RPM / 60) * 2 * Math.PI * dt;
  }

  // arm state machine
  if (arm.state === 'lift') {
    arm.phase += dt / LIFT_T;
    arm.lift = Math.min(1, easeInOut(Math.min(1, arm.phase)));
    if (arm.phase >= 1) {
      // swing to target while lifted
      arm.state = 'swing';
      arm.phase = 0;
      arm.phiFrom = arm.phi;
    }
  } else if (arm.state === 'swing') {
    arm.phase += dt / SWING_T;
    const t = easeInOut(Math.min(1, arm.phase));
    arm.phi = arm.phiFrom + (arm.phiTo - arm.phiFrom) * t;
    if (arm.phase >= 1) {
      arm.state = 'drop';
      arm.phase = 0;
    }
  } else if (arm.state === 'drop') {
    arm.phase += dt / LIFT_T;
    arm.lift = Math.max(0, 1 - easeInOut(Math.min(1, arm.phase)));
    if (arm.phase >= 1) {
      arm.lift = 0;
      arm.state = 'play';
      needleThump();
      // resolve pendingStart: actually start playback
      if (pendingStart >= 0) {
        const b = BEATS[pendingStart];
        if (b && b.preview) {
          audioEl.src = b.preview;
          audioEl.play().catch(() => {});
          isPlaying = true;
          spinning = true;
        }
        pendingStart = -1;
      }
    }
  } else if (arm.state === 'return') {
    arm.phase += dt / LIFT_T;
    arm.lift = Math.min(1, easeInOut(Math.min(1, arm.phase)));
    if (arm.phase >= 1) {
      arm.state = 'swingback';
      arm.phase = 0;
      arm.phiFrom = arm.phi;
    }
  } else if (arm.state === 'swingback') {
    arm.phase += dt / SWING_T;
    const t = easeInOut(Math.min(1, arm.phase));
    arm.phi = arm.phiFrom + (arm.phiTo - arm.phiFrom) * t;
    if (arm.phase >= 1) {
      arm.state = 'setdown';
      arm.phase = 0;
    }
  } else if (arm.state === 'setdown') {
    arm.phase += dt / LIFT_T;
    arm.lift = Math.max(0, 1 - easeInOut(Math.min(1, arm.phase)));
    if (arm.phase >= 1) {
      arm.lift = 0;
      arm.state = 'rest';
      arm.r = R_OUT;
    }
  } else if (arm.state === 'play') {
    // groove tracking: needle walks inward with playlist progress
    const target = radiusForProgress(playlistPos());
    arm.r += (target - arm.r) * Math.min(1, dt * 2);
    const wantPhi = armAngleForRadius(arm.r);
    arm.phi += (wantPhi - arm.phi) * Math.min(1, dt * 4);
  }

  // live needle wobble while playing (subtle groove vibration)
  if (arm.state === 'play' && isPlaying) {
    arm.lift = Math.max(0, 0.015 * Math.sin(ts / 90));
  }

  updateVU();
  drawDeck();
  requestAnimationFrame(tick);
}

/* ---------- wiring ---------- */
document.getElementById('playAll').addEventListener('click', () => {
  mode = 'all';
  if (BEATS.length) {
    if (currentIndex < 0) playTrack(0, false);
    else if (!isPlaying) playTrack(currentIndex, false);
  }
});

// knob drag: vertical drag adjusts volume
let knobDrag = false;
deck.addEventListener('pointerdown', (e) => {
  const rect = deck.getBoundingClientRect();
  const x = (e.clientX - rect.left) * (W / rect.width);
  const y = (e.clientY - rect.top) * (H / rect.height);
  if (Math.hypot(x - KNOB.x, y - KNOB.y) <= KNOB.r + 8) {
    knobDrag = true;
    deck.setPointerCapture(e.pointerId);
  }
});
deck.addEventListener('pointermove', (e) => {
  if (!knobDrag) return;
  const rect = deck.getBoundingClientRect();
  const y = (e.clientY - rect.top) * (H / rect.height);
  const dY = (e.movementY || 0) * (H / rect.height);
  volume = clamp(volume - dY * 0.004, 0, 1);
  if (gainNode) gainNode.gain.value = volume;
});
deck.addEventListener('pointerup', () => { knobDrag = false; });

// keyboard: space toggles play/pause of current track
window.addEventListener('keydown', (e) => {
  if (e.code === 'Space' && currentIndex >= 0) {
    e.preventDefault();
    if (isPlaying) { audioEl.pause(); isPlaying = false; spinning = false; }
    else if (audioEl.src) { audioEl.play().catch(() => {}); isPlaying = true; spinning = true; }
  }
});

/* ---------- init ---------- */
arm.phi = restAngle();
arm.state = 'rest';
loadBeats();
requestAnimationFrame((ts) => { lastFrame = ts; tick(ts); });
