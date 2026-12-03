// node test/lane.test.js  - checks measured offsets against synthetic frames with known geometry.
import { createTracker } from '../lane.js';
import { makeCamera, renderRoad, roiForCamera } from './synth.js';

const W = 480, H = 270, M2IN = 39.3701, ZNEAR = 9;
const cam = makeCamera({ W, H, hfovDeg: 68, camH: 1.35, pitchDeg: 3 });
const roi = roiForCamera(cam, { laneW: 3.66, zNear: ZNEAR, zFar: 30 });
const buf = new Uint8ClampedArray(W * H * 4);

let failures = 0, checks = 0;
function check(name, ok, detail) {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}  ${detail}`);
}

function newTracker(r = roi) {
  const t = createTracker();
  t.setup(W, H, r);
  t.configure({ sensitivity: 55, laneWidthIn: 3.66 * M2IN });
  return t;
}

function run(t, scene, frames = 6, seed = 7) {
  let res;
  for (let i = 0; i < frames; i++) {
    renderRoad(cam, { ...scene, dashPhase: (scene.dashPhase || 0) + i * 1.9 }, buf, seed + i);
    res = t.process(buf);
  }
  return res;
}

const fmt = (x) => (x === null ? 'null' : x.toFixed(1));

// 1) straight road, various offsets
for (const off of [-0.6, -0.3, 0, 0.25, 0.5]) {
  const res = run(newTracker(), { offset: off });
  const truth = off * M2IN, err = res.offsetIn === null ? Infinity : res.offsetIn - truth;
  check(`straight offset ${off} m`, res.status === 'ok' && Math.abs(err) < 2.5,
    `truth ${truth.toFixed(1)} in, got ${fmt(res.offsetIn)} in, status ${res.status}`);
}

// 2) gentle curves (R = 500 m), truth is lateral offset at the guide's near edge
for (const curve of [0.001, -0.001]) {
  const off = 0.2;
  const res = run(newTracker(), { offset: off, curve });
  const truth = (off - curve * ZNEAR * ZNEAR) * M2IN, err = res.offsetIn === null ? Infinity : res.offsetIn - truth;
  check(`curve ${curve}`, res.status === 'ok' && Math.abs(err) < 3,
    `truth ${truth.toFixed(1)} in, got ${fmt(res.offsetIn)} in, status ${res.status}`);
}

// 3) yellow left line, shadow bands, lead car
{
  const res = run(newTracker(), { offset: -0.35, leftYellow: true, shadows: [[11, 13], [19, 22]], leadCarZ: 24 });
  const truth = -0.35 * M2IN, err = res.offsetIn === null ? Infinity : res.offsetIn - truth;
  check('yellow + shadows + lead car', res.status === 'ok' && Math.abs(err) < 3,
    `truth ${truth.toFixed(1)}, got ${fmt(res.offsetIn)}, status ${res.status}`);
}

// 4) faded paint
{
  const res = run(newTracker(), { offset: 0.3, paint: 135, asphalt: 95, noise: 12 });
  const truth = 0.3 * M2IN, err = res.offsetIn === null ? Infinity : res.offsetIn - truth;
  check('faded paint', res.status !== 'lost' && Math.abs(err) < 3.5,
    `truth ${truth.toFixed(1)}, got ${fmt(res.offsetIn)}, status ${res.status}`);
}

// 5) drift right across the line into the next lane
{
  const t = newTracker();
  let res;
  for (let k = 0, off = 0; off <= 2.6001; off += 0.08, k++) {
    renderRoad(cam, { offset: off, dashPhase: k * 1.3 }, buf, 100 + k);
    res = t.process(buf);
  }
  for (let k = 0; k < 4; k++) { renderRoad(cam, { offset: 2.6, dashPhase: 50 + k * 1.3 }, buf, 300 + k); res = t.process(buf); }
  const truth = (2.6 - 3.66) * M2IN, err = res.offsetIn === null ? Infinity : res.offsetIn - truth;
  check('lane change to the right', res.status === 'ok' && Math.abs(err) < 3,
    `truth ${truth.toFixed(1)}, got ${fmt(res.offsetIn)}, status ${res.status}`);
}

// 6) guide slightly off: offsets still change by the right amount (zeroing removes the bias)
{
  const off = { ...roi, cx: roi.cx + 0.015, bottomHW: roi.bottomHW * 1.06, topY: roi.topY + 0.01 };
  const t = newTracker(off);
  const a = run(t, { offset: 0 });
  const b = run(t, { offset: 0.4 });
  const delta = b.offsetIn - a.offsetIn, truth = 0.4 * M2IN;
  check('imperfect guide, relative change', a.status === 'ok' && b.status === 'ok' && Math.abs(delta - truth) < 3,
    `bias ${fmt(a.offsetIn)} in, change ${fmt(delta)} vs ${truth.toFixed(1)}`);
}

// 7) no lines at all -> must not invent a lane
{
  const res = run(newTracker(), { offset: 0, paint: 88 });
  check('blank road', res.status === 'lost', `status ${res.status}`);
}

// timing
{
  const t = newTracker();
  renderRoad(cam, { offset: 0.1 }, buf, 5);
  const n = 200, t0 = performance.now();
  for (let i = 0; i < n; i++) t.process(buf);
  const ms = (performance.now() - t0) / n;
  check('speed', ms < 8, `${ms.toFixed(2)} ms/frame (Node, desktop CPU)`);
}

console.log(`\n${checks - failures}/${checks} passed`);
process.exit(failures ? 1 : 0);
