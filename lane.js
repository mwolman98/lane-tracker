// lane.js - lane-position pipeline. No DOM, so it runs in the browser and in Node.
//
// frame (RGBA) -> bird's-eye warp of the road guide area -> narrow-bright-stripe mask
// -> window search for each line -> quadratic fits -> car offset from lane center.
//
// Bird's-eye frame: BW x BH pixels, row 0 = far edge of the guide, row BH-1 = near edge.
// When the guide's sides sit on the lane lines, the lines land at x = laneLeftBX / laneRightBX.
// Line fits are x = a*t^2 + b*t + c with t = y / BH (0 far, 1 near).

export const DEFAULTS = Object.freeze({
  birdW: 200,
  birdH: 240,
  laneLeftBX: 50,
  laneRightBX: 150,
  nWindows: 8,
  windowMargin: 14,
  minPix: 5,
  searchMargin: 10,
  stripeD: [5, 9],   // stripe filter sample distances (bird px), max response wins
  smoothing: 0.4,    // weight of a new measurement in the running fit
  maxMiss: 10,       // frames a line is predicted before it is dropped
});

// Starting guide for a phone high on the windshield in landscape (1x lens). Adjusted in Setup.
export const DEFAULT_ROI = Object.freeze({ cx: 0.5, topY: 0.52, bottomY: 0.68, topHW: 0.045, bottomHW: 0.17 });

export function thresholdFromSensitivity(s) {
  return Math.max(8, 80 - 0.8 * s);
}

// ---------- geometry ----------

function gaussSolve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    if (p !== c) { const t = M[c]; M[c] = M[p]; M[p] = t; }
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / M[c][c];
      if (f === 0) continue;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

// H maps src points to dst points (4 pairs).
export function solveHomography(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const h = gaussSolve(A, b);
  if (!h) throw new Error('Guide shape is degenerate');
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

export function applyH(H, x, y) {
  const w = H[6] * x + H[7] * y + H[8];
  return [(H[0] * x + H[1] * y + H[2]) / w, (H[3] * x + H[4] * y + H[5]) / w];
}

export const polyX = (c, t) => c[0] * t * t + c[1] * t + c[2];

// ---------- fitting ----------

function fitOnce(xs, ys, BH, keep) {
  let n = 0, S1 = 0, S2 = 0, S3 = 0, S4 = 0, X0 = 0, X1 = 0, X2 = 0, tMin = 1, tMax = 0;
  for (let i = 0; i < xs.length; i++) {
    if (keep && !keep[i]) continue;
    const t = ys[i] / BH, x = xs[i], t2 = t * t;
    n++; S1 += t; S2 += t2; S3 += t2 * t; S4 += t2 * t2;
    X0 += x; X1 += x * t; X2 += x * t2;
    if (t < tMin) tMin = t;
    if (t > tMax) tMax = t;
  }
  if (n < 12) return null;
  const span = tMax - tMin;
  let c;
  if (span < 0.2) {
    c = [0, 0, X0 / n];
  } else if (span < 0.45 || n < 30) {
    const s = gaussSolve([[S2, S1], [S1, n]], [X1, X0]);
    if (!s) return null;
    c = [0, s[0], s[1]];
  } else {
    const lam = 0.002 * n; // light ridge on curvature so sparse dashes can't bend the fit wildly
    const s = gaussSolve([[S4 + lam, S3, S2], [S3, S2, S1], [S2, S1, n]], [X2, X1, X0]);
    if (!s) return null;
    c = s;
  }
  return { c, n, span };
}

// Both lines share one curvature term (a curve bends both lines alike); slope and offset stay
// separate because a guide that isn't perfectly aligned makes the lines spread apart.
// This lets a solid line steady the curvature of a sparse dashed one.
function fitPairOnce(L, R, BH, keepL, keepR) {
  const S = (pts, keep) => {
    const s = { n: 0, t1: 0, t2: 0, t3: 0, t4: 0, x0: 0, x1: 0, x2: 0, tMin: 1, tMax: 0 };
    for (let i = 0; i < pts.xs.length; i++) {
      if (keep && !keep[i]) continue;
      const t = pts.ys[i] / BH, x = pts.xs[i], t2 = t * t;
      s.n++; s.t1 += t; s.t2 += t2; s.t3 += t2 * t; s.t4 += t2 * t2;
      s.x0 += x; s.x1 += x * t; s.x2 += x * t2;
      if (t < s.tMin) s.tMin = t;
      if (t > s.tMax) s.tMax = t;
    }
    return s;
  };
  const l = S(L, keepL), r = S(R, keepR);
  if (l.n < 12 || r.n < 12) return null;
  const n = l.n + r.n, span = Math.max(l.tMax, r.tMax) - Math.min(l.tMin, r.tMin);
  if (span < 0.45 || l.tMax - l.tMin < 0.2 || r.tMax - r.tMin < 0.2) return null;
  const lam = 0.002 * n;
  // unknowns: a, bL, cL, bR, cR
  const s = gaussSolve([
    [l.t4 + r.t4 + lam, l.t3, l.t2, r.t3, r.t2],
    [l.t3, l.t2, l.t1, 0, 0],
    [l.t2, l.t1, l.n, 0, 0],
    [r.t3, 0, 0, r.t2, r.t1],
    [r.t2, 0, 0, r.t1, r.n],
  ], [l.x2 + r.x2, l.x1, l.x0, r.x1, r.x0]);
  if (!s) return null;
  const [a, bL, cL, bR, cR] = s;
  return { L: [a, bL, cL], R: [a, bR, cR] };
}

export function fitPair(L, R, BH) {
  const first = fitPairOnce(L, R, BH, null, null);
  if (!first) return null;
  const inliers = (pts, c) => {
    const res = pts.xs.map((x, i) => x - polyX(c, pts.ys[i] / BH));
    const rms = Math.sqrt(res.reduce((s, r) => s + r * r, 0) / Math.max(1, res.length));
    const lim = Math.max(3, 2.5 * rms);
    return Uint8Array.from(res, (r) => (Math.abs(r) <= lim ? 1 : 0));
  };
  return fitPairOnce(L, R, BH, inliers(L, first.L), inliers(R, first.R)) || first;
}

export function fitLine(xs, ys, BH) {
  const first = fitOnce(xs, ys, BH, null);
  if (!first) return null;
  const res = new Float64Array(xs.length);
  let ss = 0;
  for (let i = 0; i < xs.length; i++) {
    res[i] = xs[i] - polyX(first.c, ys[i] / BH);
    ss += res[i] * res[i];
  }
  const rms = Math.sqrt(ss / xs.length);
  const lim = Math.max(3, 2.5 * rms);
  const keep = new Uint8Array(xs.length);
  for (let i = 0; i < xs.length; i++) keep[i] = Math.abs(res[i]) <= lim ? 1 : 0;
  const second = fitOnce(xs, ys, BH, keep) || first;
  return second;
}

// ---------- tracker ----------

export function createTracker(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const BW = cfg.birdW, BH = cfg.birdH, N = BW * BH;
  const nominalW = cfg.laneRightBX - cfg.laneLeftBX;

  const feat = new Int16Array(N);
  const tmp = new Int16Array(N);
  const mask = new Uint8Array(N);
  const hist = new Float32Array(BW);
  let lut = null, Hbs = null, Hsb = null, W = 0, H = 0, carX = BW / 2;
  let roiPoly = null;

  let thr = thresholdFromSensitivity(55);
  let laneWidthIn = 144;
  let laneW = nominalW;
  let L = null, R = null; // { c:[a,b,c], miss }

  function setup(w, h, roi, carCenterX = 0.5) {
    W = w; H = h;
    const { cx, topY, bottomY, topHW, bottomHW } = roi;
    const src = [
      [(cx - topHW) * w, topY * h], [(cx + topHW) * w, topY * h],
      [(cx + bottomHW) * w, bottomY * h], [(cx - bottomHW) * w, bottomY * h],
    ];
    const dst = [[cfg.laneLeftBX, 0], [cfg.laneRightBX, 0], [cfg.laneRightBX, BH], [cfg.laneLeftBX, BH]];
    Hbs = solveHomography(dst, src);
    Hsb = solveHomography(src, dst);
    roiPoly = src;
    lut = new Int32Array(N);
    for (let by = 0; by < BH; by++) {
      for (let bx = 0; bx < BW; bx++) {
        const [sx, sy] = applyH(Hbs, bx + 0.5, by + 0.5);
        const ix = Math.floor(sx), iy = Math.floor(sy);
        lut[by * BW + bx] = (ix >= 0 && iy >= 0 && ix < w && iy < h) ? (iy * w + ix) * 4 : -1;
      }
    }
    carX = applyH(Hsb, carCenterX * w, bottomY * h)[0];
    reset();
  }

  function reset() { L = null; R = null; laneW = nominalW; }

  function configure({ sensitivity, laneWidthIn: lw } = {}) {
    if (sensitivity !== undefined) thr = thresholdFromSensitivity(sensitivity);
    if (lw) laneWidthIn = lw;
  }

  function buildMask(rgba) {
    for (let i = 0; i < N; i++) {
      const s = lut[i];
      if (s < 0) { feat[i] = -1; continue; }
      const r = rgba[s], g = rgba[s + 1], b = rgba[s + 2];
      let f = (r * 77 + g * 150 + b * 29) >> 8;
      if (((r + g) >> 1) - b > 40 && r > 110) f += 35; // lift yellow paint
      feat[i] = f;
    }
    // [1,2,1] blur, horizontal then vertical; outside pixels stay -1
    for (let y = 0; y < BH; y++) {
      const row = y * BW;
      for (let x = 0; x < BW; x++) {
        const i = row + x, c = feat[i];
        if (c < 0) { tmp[i] = -1; continue; }
        const l = x > 0 && feat[i - 1] >= 0 ? feat[i - 1] : c;
        const r = x < BW - 1 && feat[i + 1] >= 0 ? feat[i + 1] : c;
        tmp[i] = (l + 2 * c + r) >> 2;
      }
    }
    for (let y = 0; y < BH; y++) {
      const row = y * BW;
      for (let x = 0; x < BW; x++) {
        const i = row + x, c = tmp[i];
        if (c < 0) { feat[i] = -1; continue; }
        const u = y > 0 && tmp[i - BW] >= 0 ? tmp[i - BW] : c;
        const d = y < BH - 1 && tmp[i + BW] >= 0 ? tmp[i + BW] : c;
        feat[i] = (u + 2 * c + d) >> 2;
      }
    }
    // narrow bright stripe: brighter than both sides by thr, and both sides similar
    let count = 0;
    const ds = cfg.stripeD, dMax = Math.max(...ds);
    mask.fill(0);
    for (let y = 0; y < BH; y++) {
      const row = y * BW;
      for (let x = dMax; x < BW - dMax; x++) {
        const i = row + x, c = feat[i];
        if (c < 0) continue;
        let best = -1e9;
        for (let k = 0; k < ds.length; k++) {
          const l = feat[i - ds[k]], r = feat[i + ds[k]];
          if (l < 0 || r < 0) continue;
          const resp = 2 * c - l - r - Math.abs(l - r);
          if (resp > best) best = resp;
        }
        if (best > thr) { mask[i] = 1; count++; }
      }
    }
    return count;
  }

  function slidingWindow(startX) {
    const xs = [], ys = [];
    const winH = BH / cfg.nWindows, m = cfg.windowMargin;
    let x = startX, bands = 0;
    for (let w = 0; w < cfg.nWindows; w++) {
      const y1 = Math.round(BH - w * winH), y0 = Math.round(BH - (w + 1) * winH);
      const xl = Math.max(0, Math.round(x - m)), xr = Math.min(BW - 1, Math.round(x + m));
      let cnt = 0, sx = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * BW;
        // +0.5: a mask pixel's position is its center
        for (let xx = xl; xx <= xr; xx++) if (mask[row + xx]) { xs.push(xx + 0.5); ys.push(y + 0.5); cnt++; sx += xx + 0.5; }
      }
      if (cnt >= cfg.minPix) { x = sx / cnt; bands++; }
    }
    return { xs, ys, bands };
  }

  function searchAround(c) {
    const xs = [], ys = [];
    const m = cfg.searchMargin, bandH = BH / cfg.nWindows;
    const bandCount = new Int32Array(cfg.nWindows);
    for (let y = 0; y < BH; y++) {
      const xc = polyX(c, (y + 0.5) / BH) - 0.5;
      const xl = Math.max(0, Math.round(xc - m)), xr = Math.min(BW - 1, Math.round(xc + m));
      const row = y * BW;
      for (let xx = xl; xx <= xr; xx++) if (mask[row + xx]) {
        xs.push(xx + 0.5); ys.push(y + 0.5);
        bandCount[Math.min(cfg.nWindows - 1, Math.floor(y / bandH))]++;
      }
    }
    let bands = 0;
    for (const b of bandCount) if (b >= cfg.minPix) bands++;
    return { xs, ys, bands };
  }

  function evaluate(found, side) {
    if (!found || found.bands < 2 || found.xs.length < 15) return null;
    const fit = fitLine(found.xs, found.ys, BH);
    if (!fit) return null;
    const [a, b] = fit.c, xb = polyX(fit.c, 1);
    if (Math.abs(a) > 0.5 * laneW || Math.abs(b) > 0.8 * laneW) return null;
    if (Math.abs(xb - carX) > 1.6 * laneW) return null;
    if (side === 'L' && xb > carX + 0.3 * laneW) return null;
    if (side === 'R' && xb < carX - 0.3 * laneW) return null;
    return { c: fit.c, score: found.bands * 1000 + found.xs.length, xs: found.xs, ys: found.ys };
  }

  const shifted = (c, dx) => [c[0], c[1], c[2] + dx];

  function blend(prev, meas) {
    if (!prev) return { c: meas.c.slice(), miss: 0 };
    const jump = Math.abs(polyX(meas.c, 1) - polyX(prev.c, 1));
    const k = jump > 15 ? 0.75 : cfg.smoothing;
    return { c: prev.c.map((v, i) => v * (1 - k) + meas.c[i] * k), miss: 0 };
  }

  function process(rgba) {
    if (!lut) throw new Error('call setup() first');
    const maskCount = buildMask(rgba);
    const meas = { L: null, R: null };

    // 1) follow existing lines (or the position predicted from the other line)
    const predL = L ? L.c : (R ? shifted(R.c, -laneW) : null);
    const predR = R ? R.c : (L ? shifted(L.c, laneW) : null);
    if (predL) meas.L = evaluate(searchAround(predL), 'L');
    if (predR) meas.R = evaluate(searchAround(predR), 'R');

    // 2) fresh search from the column histogram for anything still missing
    if (!meas.L || !meas.R) {
      hist.fill(0);
      for (let y = Math.floor(BH * 0.35); y < BH; y++) {
        const row = y * BW;
        for (let x = 0; x < BW; x++) hist[x] += mask[row + x];
      }
      const peak = (lo, hi) => {
        lo = Math.max(2, Math.round(lo)); hi = Math.min(BW - 3, Math.round(hi));
        let best = -1, bx = -1;
        for (let x = lo; x <= hi; x++) {
          const v = hist[x - 2] + hist[x - 1] + hist[x] + hist[x + 1] + hist[x + 2];
          if (v > best) { best = v; bx = x; }
        }
        return best >= 6 ? bx : -1;
      };
      if (!meas.L) {
        const px = peak(carX - 1.35 * laneW, carX - 0.12 * laneW);
        if (px >= 0) meas.L = evaluate(slidingWindow(px), 'L');
      }
      if (!meas.R) {
        const px = peak(carX + 0.12 * laneW, carX + 1.35 * laneW);
        if (px >= 0) meas.R = evaluate(slidingWindow(px), 'R');
      }
    }

    // 3) the pair has to look like one lane; if not, keep the stronger line
    if (meas.L && meas.R) {
      const wb = polyX(meas.R.c, 1) - polyX(meas.L.c, 1);
      const wt = polyX(meas.R.c, 0) - polyX(meas.L.c, 0);
      const okW = wb > 0.6 * laneW && wb < 1.5 * laneW && Math.abs(wt - wb) < 0.45 * laneW;
      if (!okW) { if (meas.L.score >= meas.R.score) meas.R = null; else meas.L = null; }
      else {
        const pair = fitPair(meas.L, meas.R, BH);
        if (pair) { meas.L.c = pair.L; meas.R.c = pair.R; }
        const w = polyX(meas.R.c, 1) - polyX(meas.L.c, 1);
        laneW = Math.min(1.4 * nominalW, Math.max(0.7 * nominalW, 0.9 * laneW + 0.1 * w));
      }
    }

    // 4) update running fits
    if (meas.L) L = blend(L, meas.L); else if (L && ++L.miss > cfg.maxMiss) L = null;
    if (meas.R) R = blend(R, meas.R); else if (R && ++R.miss > cfg.maxMiss) R = null;

    // 5) lane change: a line that has crossed the car's center belongs to the next lane
    if (L && polyX(L.c, 1) > carX + 2) { R = L; L = null; }
    else if (R && polyX(R.c, 1) < carX - 2) { L = R; R = null; }

    const left = L ? { c: L.c, measured: !!meas.L && L.miss === 0 } : (R ? { c: shifted(R.c, -laneW), measured: false } : null);
    const right = R ? { c: R.c, measured: !!meas.R && R.miss === 0 } : (L ? { c: shifted(L.c, laneW), measured: false } : null);

    const nMeasured = (left && left.measured ? 1 : 0) + (right && right.measured ? 1 : 0);
    const out = { status: 'lost', left, right, carX, laneWidthPx: laneW, maskCount, offsetIn: null, leftIn: null, rightIn: null };
    if (left && right) {
      const xl = polyX(left.c, 1), xr = polyX(right.c, 1);
      const widthPx = (left.measured && right.measured) ? xr - xl : laneW;
      const inPerPx = laneWidthIn / widthPx;
      const center = (xl + xr) / 2;
      out.offsetIn = (carX - center) * inPerPx;       // + means car is right of center
      out.leftIn = (carX - xl) * inPerPx;             // car center to left line
      out.rightIn = (xr - carX) * inPerPx;            // car center to right line
      out.status = nMeasured === 2 ? 'ok' : nMeasured === 1 ? 'one' : 'coast';
    }
    return out;
  }

  return {
    setup, reset, configure, process,
    birdToSrc: (bx, by) => applyH(Hbs, bx, by),
    srcToBird: (sx, sy) => applyH(Hsb, sx, sy),
    get roiPoly() { return roiPoly; },
    get mask() { return mask; },
    get feat() { return feat; },
    get carX() { return carX; },
    get size() { return { BW, BH, W, H }; },
    cfg,
  };
}
