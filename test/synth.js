// Synthetic road frames for testing: a pinhole camera above a flat road.
// World: X right, Y down, Z forward (meters). Camera on the car's centerline at X = 0.

export function makeCamera({ W, H, hfovDeg = 68, camH = 1.35, pitchDeg = 3 }) {
  const f = (W / 2) / Math.tan((hfovDeg * Math.PI) / 360);
  const cx = W / 2, cy = H / 2;
  const th = (pitchDeg * Math.PI) / 180, ct = Math.cos(th), st = Math.sin(th);
  function rayToGround(u, v) {
    const xc = (u - cx) / f, yc = (v - cy) / f;
    const dx = xc, dy = yc * ct + st, dz = -yc * st + ct;
    if (dy <= 1e-6) return null;
    const t = camH / dy;
    return [t * dx, t * dz];
  }
  function project(X, Z) {
    const Y = camH;
    const xc = X, yc = Y * ct - Z * st, zc = Y * st + Z * ct;
    return [cx + (f * xc) / zc, cy + (f * yc) / zc];
  }
  return { W, H, f, rayToGround, project };
}

// Guide (ROI) whose sides sit on the lane lines of a centered, straight lane.
export function roiForCamera(cam, { laneW = 3.66, zNear = 9, zFar = 30 } = {}) {
  const [uln, vn] = cam.project(-laneW / 2, zNear), [urn] = cam.project(laneW / 2, zNear);
  const [ulf, vf] = cam.project(-laneW / 2, zFar), [urf] = cam.project(laneW / 2, zFar);
  return {
    cx: (uln + urn) / 2 / cam.W,
    topY: vf / cam.H, bottomY: vn / cam.H,
    topHW: (urf - ulf) / 2 / cam.W, bottomHW: (urn - uln) / 2 / cam.W,
  };
}

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// scene.offset: car's lateral position in meters, + = right of lane center.
export function renderRoad(cam, scene = {}, rgba = new Uint8ClampedArray(cam.W * cam.H * 4), seed = 1) {
  const {
    offset = 0, laneW = 3.66, curve = 0, dashPhase = 0, paintW = 0.15, hoodZ = 6.5,
    leftType = 'solid', rightType = 'dashed', leftYellow = false,
    paint = 225, asphalt = 88, noise = 10, shadows = [], leadCarZ = 0,
  } = scene;
  const rand = rng(seed);
  const { W, H } = cam;
  const SS = 2;
  const lines = (Z) => {
    const c = -offset + curve * Z * Z;
    return [
      { x: c - 1.5 * laneW, type: 'dashed', yellow: false },
      { x: c - 0.5 * laneW, type: leftType, yellow: leftYellow },
      { x: c + 0.5 * laneW, type: rightType, yellow: false },
      { x: c + 1.5 * laneW, type: 'dashed', yellow: false },
    ];
  };
  for (let v = 0; v < H; v++) {
    for (let u = 0; u < W; u++) {
      let R = 0, G = 0, B = 0;
      for (let sy = 0; sy < SS; sy++) for (let sx = 0; sx < SS; sx++) {
        const g = cam.rayToGround(u + (sx + 0.5) / SS, v + (sy + 0.5) / SS);
        let r, gg, b;
        if (!g || g[1] > 250) { r = 150; gg = 180; b = 215; }
        else {
          const [X, Z] = g;
          if (Z < hoodZ) { r = 35; gg = 38; b = 42; }
          else {
            const tex = asphalt + 8 * Math.sin(X * 7.1 + Z * 3.3) * Math.cos(Z * 1.7);
            r = gg = b = tex;
            for (const ln of lines(Z)) {
              if (Math.abs(X - ln.x) < paintW / 2 && (ln.type === 'solid' || ((Z + dashPhase) % 12 + 12) % 12 < 3)) {
                if (ln.yellow) { r = paint * 0.95; gg = paint * 0.82; b = paint * 0.3; } else { r = gg = b = paint; }
              }
            }
            const cLane = -offset + curve * Z * Z;
            if (leadCarZ && Z > leadCarZ && Z < leadCarZ + 4 && Math.abs(X - cLane) < 0.9) { r = 25; gg = 25; b = 30; }
            for (const [z0, z1] of shadows) if (Z > z0 && Z < z1) { r *= 0.55; gg *= 0.55; b *= 0.6; }
          }
        }
        R += r; G += gg; B += b;
      }
      const n = (rand() - 0.5) * 2 * noise;
      const p = (v * W + u) * 4;
      rgba[p] = R / (SS * SS) + n; rgba[p + 1] = G / (SS * SS) + n; rgba[p + 2] = B / (SS * SS) + n; rgba[p + 3] = 255;
    }
  }
  return rgba;
}
