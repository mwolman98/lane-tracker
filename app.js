import { createTracker, DEFAULT_ROI, polyX } from './lane.js';

const VERSION = '1.0.0';
const STORE = 'laneTracker.v1';
const PROC_MAX = 480; // longest side of the frame the pipeline sees

const DEFAULT_SETTINGS = {
  roi: { ...DEFAULT_ROI },
  sensitivity: 55,
  laneWidthFt: 12,
  carWidthIn: 72,
  zeroIn: 0,
  units: 'in',
  maxFps: 15,
  cameraId: '',
  view: 'camera',
  debug: false,
};

const $ = (id) => document.getElementById(id);
const video = $('video'), overlay = $('overlay'), frame = $('frame');
const octx = overlay.getContext('2d');
const bird = $('bird'), bctx = bird.getContext('2d');

// ---------- settings ----------
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE) || '{}');
    return { ...DEFAULT_SETTINGS, ...s, roi: { ...DEFAULT_SETTINGS.roi, ...(s.roi || {}) } };
  } catch { return structuredClone(DEFAULT_SETTINGS); }
}
let saveTimer = 0;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { try { localStorage.setItem(STORE, JSON.stringify(settings)); } catch {} }, 200);
}
let settings = loadSettings();

// ---------- state ----------
const tracker = createTracker();
const proc = document.createElement('canvas');
const pctx = proc.getContext('2d', { willReadFrequently: true });
let stream = null, objectUrl = null, running = false;
let vw = 0, vh = 0, pw = 0, ph = 0, needSetup = true;
let lastProc = 0, fps = 0, last = null, zeroing = null, wakeLock = null, drag = null;
let birdImg = null;

// ---------- sources ----------
async function startCamera() {
  $('introMsg').hidden = true;
  if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
    return showIntroError('Camera access needs HTTPS. Open this page from its https:// address in Safari.');
  }
  stopSource();
  const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
  const want = settings.cameraId ? { ...base, deviceId: { exact: settings.cameraId } } : { ...base, facingMode: { ideal: 'environment' } };
  try {
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: want }); }
    catch (e) {
      if (!settings.cameraId) throw e;
      settings.cameraId = ''; save();
      stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, facingMode: { ideal: 'environment' } } });
    }
  } catch (e) {
    return showIntroError(e.name === 'NotAllowedError'
      ? 'Camera permission was denied. In Settings › Safari › Camera, allow access, then reload.'
      : `Couldn't open the camera (${e.name || e}).`);
  }
  video.srcObject = stream;
  video.loop = false;
  stream.getVideoTracks()[0]?.addEventListener('ended', () => running && toast('Camera stopped. Tap Stop, then Start camera.'));
  await begin();
  listCameras();
}

async function startFile(file) {
  if (!file) return;
  stopSource();
  objectUrl = URL.createObjectURL(file);
  video.srcObject = null;
  video.src = objectUrl;
  video.loop = true;
  await begin();
}

async function begin() {
  try { await video.play(); } catch {}
  gen++;
  running = true;
  needSetup = true;
  tracker.reset();
  $('intro').hidden = true;
  $('hud').hidden = false;
  $('bar').hidden = false;
  applyView();
  keepAwake();
  schedule();
}

function stopSource() {
  running = false;
  if (stream) { stream.getTracks().forEach((t) => t.stop()); stream = null; }
  if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = null; }
  video.removeAttribute('src');
  video.srcObject = null;
}

function stopAll() {
  stopSource();
  closeSetup();
  releaseWake();
  $('hud').hidden = true;
  $('bar').hidden = true;
  $('bird').hidden = true;
  $('intro').hidden = false;
  octx.clearRect(0, 0, overlay.width, overlay.height);
}

function showIntroError(msg) {
  const el = $('introMsg');
  el.textContent = msg;
  el.hidden = false;
  $('intro').hidden = false;
}

async function listCameras() {
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const sel = $('sel_cam');
    sel.innerHTML = '<option value="">Default back camera</option>';
    devs.forEach((d, i) => {
      const o = document.createElement('option');
      o.value = d.deviceId;
      o.textContent = d.label || `Camera ${i + 1}`;
      sel.appendChild(o);
    });
    sel.value = settings.cameraId || '';
  } catch {}
}

// ---------- wake lock ----------
async function keepAwake() {
  try { if ('wakeLock' in navigator && !wakeLock) { wakeLock = await navigator.wakeLock.request('screen'); wakeLock.addEventListener('release', () => { wakeLock = null; }); } } catch {}
}
function releaseWake() { try { wakeLock?.release(); } catch {} wakeLock = null; }
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running) {
    keepAwake();
    video.play().catch(() => {});
    if (stream && stream.getVideoTracks()[0]?.readyState === 'ended') startCamera();
  }
});

// ---------- frame loop ----------
// gen guards against a stale callback from a previous source starting a second loop
let gen = 0;
function schedule() {
  if (!running) return;
  const g = gen;
  if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => tick(g));
  else requestAnimationFrame(() => tick(g));
}

function tick(g) {
  if (!running || g !== gen) return;
  schedule();
  const now = performance.now();
  if (now - lastProc < 1000 / settings.maxFps - 3) return;
  if (!video.videoWidth || video.readyState < 2) return;
  if (video.videoWidth !== vw || video.videoHeight !== vh) { vw = video.videoWidth; vh = video.videoHeight; needSetup = true; }
  if (needSetup) setupPipeline();
  try {
    pctx.drawImage(video, 0, 0, pw, ph);
    const t0 = performance.now();
    const res = tracker.process(pctx.getImageData(0, 0, pw, ph).data);
    res.ms = performance.now() - t0;
    if (lastProc) fps = fps ? fps * 0.9 + 100 / (now - lastProc) : 1000 / (now - lastProc);
    lastProc = now;
    last = res;
    handleZeroing(res);
    render(res);
  } catch (e) {
    console.error(e);
  }
}

function setupPipeline() {
  const s = PROC_MAX / Math.max(vw, vh);
  pw = Math.round(vw * s); ph = Math.round(vh * s);
  proc.width = pw; proc.height = ph;
  tracker.setup(pw, ph, settings.roi, 0.5);
  tracker.configure({ sensitivity: settings.sensitivity, laneWidthIn: settings.laneWidthFt * 12 });
  layout();
  needSetup = false;
}

function layout() {
  const stage = $('stage').getBoundingClientRect();
  const W = stage.width, H = stage.height;
  const ar = vw && vh ? vw / vh : 16 / 9;
  let fw = W, fh = W / ar;
  if (fh > H) { fh = H; fw = H * ar; }
  frame.style.width = `${fw}px`;
  frame.style.height = `${fh}px`;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  overlay.width = Math.round(fw * dpr);
  overlay.height = Math.round(fh * dpr);
}
window.addEventListener('resize', () => { layout(); if (last) draw(last); });

// ---------- output ----------
const units = () => (settings.units === 'cm' ? { k: 2.54, u: 'cm' } : { k: 1, u: 'in' });
const fmtLen = (inches) => {
  const { k, u } = units();
  const v = inches * k;
  return `${Math.abs(v) < 10 ? v.toFixed(1) : Math.round(v)} ${u}`;
};

function render(res) {
  updateHud(res);
  if (settings.view === 'camera') draw(res);
  if (settings.debug || document.body.classList.contains('setup')) drawBird(res);
}

function updateHud(res) {
  const status = $('status');
  const labels = { ok: 'Both lines', one: 'One line', coast: 'Holding', lost: 'Searching' };
  status.textContent = zeroing ? 'Zeroing…' : labels[res.status];
  status.className = `pill ${res.status}`;
  $('perf').textContent = `${Math.round(fps)} fps · ${res.ms.toFixed(1)} ms`;
  const car = $('car');
  if (res.offsetIn === null) {
    $('arrow').textContent = '';
    $('offset').textContent = '--';
    $('unit').textContent = '';
    $('sub').textContent = 'looking for lane lines';
    $('clearL').textContent = '';
    $('clearR').textContent = '';
    car.className = 'dim';
    return;
  }
  const o = res.offsetIn - settings.zeroIn; // + = right of center
  const { k, u } = units();
  const mag = Math.abs(o * k);
  const centered = Math.abs(o) < 1;
  $('arrow').textContent = centered ? '' : o < 0 ? '◀' : '▶';
  $('offset').textContent = centered ? '0' : mag < 10 ? mag.toFixed(1) : String(Math.round(mag));
  $('unit').textContent = u;
  $('sub').textContent = centered ? 'centered' : `${o < 0 ? 'left' : 'right'} of center`;

  const laneIn = settings.laneWidthFt * 12, carW = settings.carWidthIn;
  const leftClear = laneIn / 2 + o - carW / 2, rightClear = laneIn / 2 - o - carW / 2;
  $('clearL').textContent = `L ${fmtLen(leftClear)}`;
  $('clearR').textContent = `R ${fmtLen(rightClear)}`;
  const minClear = Math.min(leftClear, rightClear);
  const wPct = (carW / laneIn) * 100;
  const leftPct = Math.max(-wPct / 2, Math.min(100 - wPct / 2, (leftClear / laneIn) * 100));
  car.style.width = `${wPct}%`;
  car.style.left = `${leftPct}%`;
  car.className = minClear < 6 ? 'bad' : minClear < 15 ? 'warn' : '';
  if (res.status === 'coast') car.classList.add('dim');
}

function draw(res) {
  const W = overlay.width, H = overlay.height;
  octx.clearRect(0, 0, W, H);
  if (!pw) return;
  const sx = W / pw, sy = H / ph, lw = Math.max(2, W / 300);
  const { BH } = tracker.size;
  const toScreen = (bx, by) => { const [x, y] = tracker.birdToSrc(bx, by); return [x * sx, y * sy]; };
  const setupMode = document.body.classList.contains('setup');

  if (setupMode || !res || res.status === 'lost') drawGuide(sx, sy, setupMode, lw);

  if (res && res.left && res.right) {
    const pts = (c) => { const a = []; for (let i = 0; i <= 16; i++) { const t = i / 16; a.push(toScreen(polyX(c, t), t * BH)); } return a; };
    const L = pts(res.left.c), R = pts(res.right.c);
    const o = res.offsetIn - settings.zeroIn;
    const laneIn = settings.laneWidthFt * 12, carW = settings.carWidthIn;
    const minClear = laneIn / 2 - Math.abs(o) - carW / 2;
    const rgb = minClear < 6 ? '255,69,58' : minClear < 15 ? '255,204,0' : '52,199,89';
    octx.beginPath();
    L.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y)));
    for (let i = R.length - 1; i >= 0; i--) octx.lineTo(R[i][0], R[i][1]);
    octx.closePath();
    octx.fillStyle = `rgba(${rgb},${res.status === 'ok' ? 0.22 : 0.12})`;
    octx.fill();
    for (const [P, line] of [[L, res.left], [R, res.right]]) {
      octx.beginPath();
      P.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y)));
      octx.setLineDash(line.measured ? [] : [lw * 4, lw * 3]);
      octx.lineWidth = lw * 1.6;
      octx.strokeStyle = line.measured ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.5)';
      octx.stroke();
    }
    octx.setLineDash([]);
  }
  // car centerline marker at the guide's near edge
  const [cx, cy] = toScreen(tracker.carX, BH);
  octx.beginPath();
  octx.moveTo(cx, cy - lw * 10); octx.lineTo(cx - lw * 5, cy + lw * 2); octx.lineTo(cx + lw * 5, cy + lw * 2);
  octx.closePath();
  octx.fillStyle = 'rgba(10,132,255,0.95)';
  octx.fill();
}

function guideCorners() {
  const r = settings.roi;
  return [
    [(r.cx - r.topHW) * pw, r.topY * ph], [(r.cx + r.topHW) * pw, r.topY * ph],
    [(r.cx + r.bottomHW) * pw, r.bottomY * ph], [(r.cx - r.bottomHW) * pw, r.bottomY * ph],
  ];
}

function drawGuide(sx, sy, handles, lw) {
  const c = guideCorners().map(([x, y]) => [x * sx, y * sy]);
  octx.beginPath();
  c.forEach(([x, y], i) => (i ? octx.lineTo(x, y) : octx.moveTo(x, y)));
  octx.closePath();
  octx.setLineDash(handles ? [] : [lw * 3, lw * 3]);
  octx.lineWidth = lw;
  octx.strokeStyle = handles ? 'rgba(255,214,10,0.95)' : 'rgba(255,255,255,0.4)';
  octx.stroke();
  octx.setLineDash([]);
  if (!handles) return;
  const dot = (x, y, r) => { octx.beginPath(); octx.arc(x, y, r, 0, Math.PI * 2); octx.fillStyle = 'rgba(255,214,10,0.9)'; octx.fill(); };
  c.forEach(([x, y]) => dot(x, y, lw * 5));
  const mx = (c[2][0] + c[3][0]) / 2, my = (c[0][1] + c[3][1]) / 2;
  dot(mx, my, lw * 4); // drag to move the whole guide sideways
}

function drawBird(res) {
  const { BW, BH } = tracker.size;
  if (!birdImg) birdImg = bctx.createImageData(BW, BH);
  const d = birdImg.data, feat = tracker.feat, mask = tracker.mask;
  for (let i = 0, p = 0; i < BW * BH; i++, p += 4) {
    if (mask[i]) { d[p] = 255; d[p + 1] = 70; d[p + 2] = 60; }
    else { const v = feat[i] < 0 ? 0 : feat[i] >> 1; d[p] = d[p + 1] = d[p + 2] = v; }
    d[p + 3] = 255;
  }
  bctx.putImageData(birdImg, 0, 0);
  bctx.lineWidth = 2;
  for (const line of [res?.left, res?.right]) {
    if (!line) continue;
    bctx.beginPath();
    for (let y = 0; y <= BH; y += 8) { const x = polyX(line.c, y / BH); y ? bctx.lineTo(x, y) : bctx.moveTo(x, y); }
    bctx.strokeStyle = line.measured ? '#34c759' : 'rgba(52,199,89,0.5)';
    bctx.stroke();
  }
  bctx.fillStyle = '#0a84ff';
  bctx.fillRect(tracker.carX - 2, BH - 10, 4, 10);
}

// ---------- zero ----------
function startZero() {
  if (!last || last.status !== 'ok') return toast('Zero needs both lane lines in view. Park centered in a marked lane.');
  zeroing = { samples: [], until: performance.now() + 6000 };
  toast('Hold still, centered…');
}
function handleZeroing(res) {
  if (!zeroing) return;
  if (res.status === 'ok') zeroing.samples.push(res.offsetIn);
  if (zeroing.samples.length >= 20) {
    const s = zeroing.samples.sort((a, b) => a - b);
    settings.zeroIn = s[Math.floor(s.length / 2)];
    save();
    zeroing = null;
    updateZeroLabel();
    toast(`Zero set. Readings now correct for a ${fmtLen(Math.abs(settings.zeroIn))} mounting offset.`);
  } else if (performance.now() > zeroing.until) {
    zeroing = null;
    toast('Zero failed: lines kept dropping out. Try again with both lines clearly visible.');
  }
}
function updateZeroLabel() {
  $('zeroVal').textContent = settings.zeroIn ? `${fmtLen(settings.zeroIn)} (${settings.zeroIn < 0 ? 'left' : 'right'})` : 'none';
}

// ---------- setup sheet ----------
const sliders = ['topY', 'topHW', 'bottomY', 'bottomHW', 'cx'];
function syncControls() {
  for (const k of sliders) {
    $(`s_${k}`).value = settings.roi[k];
    $(`o_${k}`).textContent = (settings.roi[k] * 100).toFixed(1) + '%';
  }
  $('s_sens').value = settings.sensitivity; $('o_sens').textContent = settings.sensitivity;
  $('s_fps').value = settings.maxFps; $('o_fps').textContent = settings.maxFps;
  $('c_debug').checked = settings.debug;
  $('n_lane').value = settings.laneWidthFt;
  $('n_car').value = settings.carWidthIn;
  $('sel_units').value = settings.units;
  updateZeroLabel();
  $('version').textContent = `Lane Tracker ${VERSION}`;
}

function clampRoi(r) {
  r.topY = Math.min(Math.max(r.topY, 0.03), 0.97);
  r.bottomY = Math.min(Math.max(r.bottomY, r.topY + 0.03), 0.995);
  r.topHW = Math.min(Math.max(r.topHW, 0.004), 0.45);
  r.bottomHW = Math.min(Math.max(r.bottomHW, r.topHW + 0.005), 0.7);
  r.cx = Math.min(Math.max(r.cx, 0.1), 0.9);
  return r;
}

function roiChanged() {
  clampRoi(settings.roi);
  needSetup = true;
  save();
  syncControls();
  if (pw && !running) { setupPipeline(); }
  if (last && pw) draw(last);
}

function openSetup() {
  document.body.classList.add('setup');
  $('sheet').hidden = false;
  $('bird').hidden = false;
  syncControls();
  layout();
  if (last) draw(last);
}
function closeSetup() {
  document.body.classList.remove('setup');
  $('sheet').hidden = true;
  $('bird').hidden = !settings.debug || !running;
  layout();
  if (last) draw(last);
}

function applyView() {
  document.body.classList.toggle('gauge-view', settings.view === 'gauge');
  $('btnView').textContent = settings.view === 'gauge' ? 'Camera' : 'Gauge';
  $('bird').hidden = !(settings.debug || document.body.classList.contains('setup'));
  if (settings.view === 'gauge') octx.clearRect(0, 0, overlay.width, overlay.height);
}

// dragging the guide corners on the video
function toProc(e) {
  const r = overlay.getBoundingClientRect();
  return [((e.clientX - r.left) / r.width) * pw, ((e.clientY - r.top) / r.height) * ph];
}
overlay.addEventListener('pointerdown', (e) => {
  if (!document.body.classList.contains('setup') || !pw) return;
  const [x, y] = toProc(e);
  const c = guideCorners();
  const mid = [(c[2][0] + c[3][0]) / 2, (c[0][1] + c[3][1]) / 2];
  const cands = [['top', c[0]], ['top', c[1]], ['bottom', c[2]], ['bottom', c[3]], ['move', mid]];
  const tol = (40 / overlay.getBoundingClientRect().width) * pw;
  let best = null, bd = Infinity;
  for (const [kind, [px, py]] of cands) { const dd = Math.hypot(px - x, py - y); if (dd < bd) { bd = dd; best = kind; } }
  if (bd > tol) return;
  drag = { kind: best, x0: x, cx0: settings.roi.cx };
  overlay.setPointerCapture(e.pointerId);
  e.preventDefault();
});
overlay.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const [x, y] = toProc(e), r = settings.roi;
  if (drag.kind === 'top') { r.topY = y / ph; r.topHW = Math.abs(x / pw - r.cx); }
  else if (drag.kind === 'bottom') { r.bottomY = y / ph; r.bottomHW = Math.abs(x / pw - r.cx); }
  else { r.cx = drag.cx0 + (x - drag.x0) / pw; }
  roiChanged();
  e.preventDefault();
});
const endDrag = () => { drag = null; };
overlay.addEventListener('pointerup', endDrag);
overlay.addEventListener('pointercancel', endDrag);

// ---------- toast ----------
let toastTimer = 0;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3200);
}

// ---------- wiring ----------
$('btnCam').addEventListener('click', startCamera);
$('fileInput').addEventListener('change', (e) => startFile(e.target.files[0]));
$('btnSetup').addEventListener('click', () => (document.body.classList.contains('setup') ? closeSetup() : openSetup()));
$('btnDone').addEventListener('click', closeSetup);
$('btnZero').addEventListener('click', startZero);
$('btnZero2').addEventListener('click', startZero);
$('btnClearZero').addEventListener('click', () => { settings.zeroIn = 0; save(); updateZeroLabel(); toast('Zero cleared'); });
$('btnView').addEventListener('click', () => { settings.view = settings.view === 'gauge' ? 'camera' : 'gauge'; save(); applyView(); });
$('btnStop').addEventListener('click', stopAll);
$('btnResetGuide').addEventListener('click', () => { settings.roi = { ...DEFAULT_ROI }; roiChanged(); });
$('btnResetAll').addEventListener('click', () => {
  if (!confirm('Reset all settings, including the guide and zero?')) return;
  settings = structuredClone(DEFAULT_SETTINGS);
  save(); syncControls(); applyView(); needSetup = true;
});
for (const k of sliders) $(`s_${k}`).addEventListener('input', (e) => { settings.roi[k] = parseFloat(e.target.value); roiChanged(); });
$('s_sens').addEventListener('input', (e) => {
  settings.sensitivity = parseInt(e.target.value, 10);
  $('o_sens').textContent = settings.sensitivity;
  tracker.configure({ sensitivity: settings.sensitivity }); save();
});
$('s_fps').addEventListener('input', (e) => { settings.maxFps = parseInt(e.target.value, 10); $('o_fps').textContent = settings.maxFps; save(); });
$('c_debug').addEventListener('change', (e) => { settings.debug = e.target.checked; save(); applyView(); });
$('n_lane').addEventListener('change', (e) => {
  const v = parseFloat(e.target.value);
  if (v >= 8 && v <= 15) { settings.laneWidthFt = v; tracker.configure({ laneWidthIn: v * 12 }); save(); }
});
$('n_car').addEventListener('change', (e) => { const v = parseFloat(e.target.value); if (v >= 50 && v <= 110) { settings.carWidthIn = v; save(); } });
$('sel_units').addEventListener('change', (e) => { settings.units = e.target.value; save(); updateZeroLabel(); });
$('sel_cam').addEventListener('change', (e) => { settings.cameraId = e.target.value; save(); if (stream) startCamera(); });

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('./sw.js').catch(() => {});
}

// hooks for automated tests
window.__lane = { get last() { return last; }, get settings() { return settings; }, tracker };
syncControls();
