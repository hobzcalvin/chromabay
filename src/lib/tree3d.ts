// 3D auto-layout for things that aren't flat (a Christmas tree): several 2D camera scans of the same
// LEDs from different angles → each LED's 3D position → "unwrapped" about the trunk into a 2D ledmap,
// so a pattern that moves sideways goes AROUND the tree and one that moves vertically goes up/down it.
//
// Input is what the 2D pipeline already produces per scan: points[ledIndex] in image coordinates
// normalised by image width (null = not seen in that scan). LED identity comes from the structured-light
// code, so there is no feature matching problem: the same index is the same LED in every view.
//
// Pipeline:
//  1. Orthographic "turntable" factorization (Tomasi–Kanade with missing data): every view sees the
//     tree as if rotated about a vertical axis — x is a rank-2 function of the LED's horizontal position,
//     y is its height. Alternating least squares from a few rotation-step guesses, then the metric
//     upgrade that makes each view a scaled rotation. Works with LEDs hidden in most views (the far side
//     of a tree is dark in every shot).
//  2. Perspective bundle adjustment (Levenberg–Marquardt, LED blocks eliminated by Schur complement,
//     Huber-robust): per-view full camera pose (handheld walk-around or a fixed phone with the tree
//     turned), one shared focal length. Fixes the depth/height distortion the orthographic model has.
//  3. Orthographic reconstructions are mirror-ambiguous (turning left looks like turning right). The
//     perspective fit usually tells them apart; otherwise the direction the user was told to go decides.
//  4. Outlier observations are dropped and the fit re-run; LEDs seen once are placed on their camera
//     ray next to their string neighbours; every LED no scan saw is filled in along the string (it is
//     one string wound round the tree, so LED i lies between i−1 and i+1) — a guess beats a hole.
//  5. Trunk axis = normal of the plane the cameras orbit in (through the LED cloud's centre), then
//     cylindrical coordinates: angle around the trunk + height up it.
import type { Ledmap, Pt } from './autoLayout';

export type P3 = { x: number; y: number; z: number };
export type TreeView = {
  points: (Pt | null)[];
  /** Image height ÷ width (points are normalised by width, so y spans 0..aspect). Default 9/16. */
  aspect?: number;
};
export type TreeOpts = {
  /** Direction the viewpoint moved between scans, as the user was told: +1 = the camera went to its
   *  right around the tree (equivalently: the tree was turned so the side facing the camera moved left).
   *  -1 the other way, 0 unknown. Only used when the 3D fit itself can't tell mirror images apart. */
  direction?: 1 | -1 | 0;
  /** Initial focal length in image widths (a phone's main camera is ~0.75–0.85). */
  focal?: number;
  onStatus?: (m: string) => void;
};
export type LedSource = 'tri' | 'ray' | 'interp';
export type Unwrapped = { a: number; h: number; r: number };   // a: turns around the trunk [0,1), h: 0 top..1 bottom, r: radius / tree height
export type TreeRecon = {
  ok: boolean;
  reason: string;
  pts3: (P3 | null)[];              // per LED, trunk frame: y up along the trunk, x/z horizontal, units = tree height
  source: (LedSource | null)[];
  seenIn: number[];                 // views each LED was decoded in
  unwrapped: (Unwrapped | null)[];
  cameras: { center: P3; right: P3; up: P3; forward: P3 }[];   // trunk frame
  focal: number;
  rmsPx: number;                    // reprojection RMS, in units of 1/1000 image width
  mirrorDecided: 'fit' | 'direction' | 'guess';
  mirrorRatio: number;              // cost(mirror) / cost(chosen); ≫1 = the fit itself was sure
  thetaDeg: number[];               // each view's angle around the trunk (first = 0)
};

type Obs = { k: number; i: number; u: number; v: number };
type Cam = { R: number[]; t: number[] };   // world → camera: Xc = R·X + t (camera: x right, y down, z forward)

// ---------------------------------------------------------------------------------------------
// small linear algebra

function solveDense(A: number[][], b: number[]): number[] | null {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-14) return null;
    if (p !== c) [M[p], M[c]] = [M[c], M[p]];
    const inv = 1 / M[c][c];
    for (let r = c + 1; r < n; r++) { const f = M[r][c] * inv; if (!f) continue; for (let j = c; j <= n; j++) M[r][j] -= f * M[c][j]; }
  }
  const x = new Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let j = r + 1; j < n; j++) s -= M[r][j] * x[j]; x[r] = s / M[r][r]; }
  return x.every(Number.isFinite) ? x : null;
}
function inv3(m: number[]): number[] | null {   // row-major 3×3
  const [a, b, c, d, e, f, g, h, i] = m;
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g, det = a * A + b * B + c * C;
  if (Math.abs(det) < 1e-300) return null;
  const s = 1 / det;
  return [A * s, -(b * i - c * h) * s, (b * f - c * e) * s, B * s, (a * i - c * g) * s, -(a * f - c * d) * s, C * s, -(a * h - b * g) * s, (a * e - b * d) * s];
}
const mv = (R: number[], p: number[]) => [R[0] * p[0] + R[1] * p[1] + R[2] * p[2], R[3] * p[0] + R[4] * p[1] + R[5] * p[2], R[6] * p[0] + R[7] * p[1] + R[8] * p[2]];
const mtv = (R: number[], p: number[]) => [R[0] * p[0] + R[3] * p[1] + R[6] * p[2], R[1] * p[0] + R[4] * p[1] + R[7] * p[2], R[2] * p[0] + R[5] * p[1] + R[8] * p[2]];
function mm(A: number[], B: number[]): number[] {
  const o = new Array(9);
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) o[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
  return o;
}
function rodrigues(w: number[]): number[] {
  const th = Math.hypot(w[0], w[1], w[2]);
  if (th < 1e-12) return [1, -w[2], w[1], w[2], 1, -w[0], -w[1], w[0], 1];
  const k = w.map((x) => x / th), c = Math.cos(th), s = Math.sin(th), C = 1 - c;
  const [x, y, z] = k;
  return [c + x * x * C, x * y * C - z * s, x * z * C + y * s, y * x * C + z * s, c + y * y * C, y * z * C - x * s, z * x * C - y * s, z * y * C + x * s, c + z * z * C];
}
/** Rotation about world +Y by a (radians). */
const rotY = (a: number) => [Math.cos(a), 0, Math.sin(a), 0, 1, 0, -Math.sin(a), 0, Math.cos(a)];
const BASE = [1, 0, 0, 0, -1, 0, 0, 0, -1];   // camera looking along world −Z, y down = world −Y
const dot3 = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm3 = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const median = (v: number[]) => { if (!v.length) return 0; const s = [...v].sort((a, b) => a - b); return s[s.length >> 1]; };
const wrapPi = (a: number) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

/** Eigen-decomposition of a symmetric 3×3 (Jacobi). Returns eigenvalues ascending with vectors. */
function eigSym3(S: number[]): { val: number[]; vec: number[][] } {
  const a = [[S[0], S[1], S[2]], [S[3], S[4], S[5]], [S[6], S[7], S[8]]];
  const v = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0; for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] * a[p][q];
    if (off < 1e-22) break;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) {
      if (Math.abs(a[p][q]) < 1e-300) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
      for (let k = 0; k < 3; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
      for (let k = 0; k < 3; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
    }
  }
  const idx = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j]);
  return { val: idx.map((i) => a[i][i]), vec: idx.map((i) => [v[0][i], v[1][i], v[2][i]]) };
}

// ---------------------------------------------------------------------------------------------
// 1. orthographic turntable factorization

type Ortho = { X: Float64Array; Z: Float64Array; Y: Float64Array; a: number[]; b: number[]; tx: number[]; s: number[]; ty: number[]; rms: number };

function orthoALS(obs: Obs[], K: number, leds: number[], thetaInit: number[], iters = 150): Ortho {
  const n = leds.length, slot = new Map(leds.map((i, j) => [i, j]));
  const X = new Float64Array(n), Z = new Float64Array(n), Y = new Float64Array(n);
  const a = thetaInit.map(Math.cos), b = thetaInit.map((t) => -Math.sin(t));
  const tx = new Array(K).fill(0), s = new Array(K).fill(1), ty = new Array(K).fill(0);
  // Robust: each observation carries a weight, re-estimated from its residual (Cauchy) once the fit
  // has settled a little — a misread code puts an LED somewhere random in one view.
  type WObs = Obs & { w: number };
  const wobs: WObs[] = obs.filter((o) => slot.has(o.i)).map((o) => ({ ...o, w: 1 }));
  const byLed: WObs[][] = leds.map(() => []), byView: WObs[][] = Array.from({ length: K }, () => []);
  for (const o of wobs) { byLed[slot.get(o.i)!].push(o); byView[o.k].push(o); }
  for (let k = 0; k < K; k++) { tx[k] = median(byView[k].map((o) => o.u)); ty[k] = median(byView[k].map((o) => o.v)); }
  let rms = Infinity;
  for (let it = 0; it < iters; it++) {
    // LEDs given views
    for (let j = 0; j < n; j++) {
      let saa = 1e-9, sab = 0, sbb = 1e-9, sau = 0, sbu = 0, ys = 0, yw = 0;
      for (const o of byLed[j]) {
        const A = a[o.k], B = b[o.k], u = o.u - tx[o.k], w = o.w;
        saa += w * A * A; sab += w * A * B; sbb += w * B * B; sau += w * A * u; sbu += w * B * u;
        ys += w * s[o.k] * (ty[o.k] - o.v); yw += w * s[o.k] * s[o.k];
      }
      const det = saa * sbb - sab * sab;
      if (Math.abs(det) > 1e-12) { X[j] = (sbb * sau - sab * sbu) / det; Z[j] = (saa * sbu - sab * sau) / det; }
      Y[j] = yw ? ys / yw : 0;
    }
    // gauge: centre + whiten the horizontal cloud, unit-mean height scale
    let mx = 0, mz = 0, my = 0; for (let j = 0; j < n; j++) { mx += X[j]; mz += Z[j]; my += Y[j]; } mx /= n; mz /= n; my /= n;
    let cxx = 0, cxz = 0, czz = 0, cyy = 0;
    for (let j = 0; j < n; j++) { X[j] -= mx; Z[j] -= mz; Y[j] -= my; cxx += X[j] * X[j]; cxz += X[j] * Z[j]; czz += Z[j] * Z[j]; cyy += Y[j] * Y[j]; }
    for (let k = 0; k < K; k++) { tx[k] += a[k] * mx + b[k] * mz; ty[k] -= s[k] * my; }
    // whitening W = C^{-1/2} keeps the free 2×2 gauge well-conditioned
    const tr = cxx + czz, dt = cxx * czz - cxz * cxz, disc = Math.sqrt(Math.max(0, tr * tr / 4 - dt));
    const l1 = tr / 2 + disc, l2 = Math.max(1e-12, tr / 2 - disc);
    if (l2 > 1e-9 * l1) {
      const ang = 0.5 * Math.atan2(2 * cxz, cxx - czz), c = Math.cos(ang), sn = Math.sin(ang);
      const f1 = Math.sqrt(n / l1), f2 = Math.sqrt(n / l2);
      // W = Rot·diag(f1,f2)·Rotᵀ
      const w11 = c * c * f1 + sn * sn * f2, w12 = c * sn * (f1 - f2), w22 = sn * sn * f1 + c * c * f2;
      for (let j = 0; j < n; j++) { const x = X[j], z = Z[j]; X[j] = w11 * x + w12 * z; Z[j] = w12 * x + w22 * z; }
      // (a,b)·W⁻¹ keeps the model unchanged
      const det = w11 * w22 - w12 * w12, i11 = w22 / det, i12 = -w12 / det, i22 = w11 / det;
      for (let k = 0; k < K; k++) { const A = a[k], B = b[k]; a[k] = A * i11 + B * i12; b[k] = A * i12 + B * i22; }
    }
    const ys = Math.sqrt(cyy / n) || 1;
    for (let j = 0; j < n; j++) Y[j] /= ys;
    for (let k = 0; k < K; k++) s[k] *= ys;
    // views given LEDs
    let err = 0, cnt = 0;
    for (let k = 0; k < K; k++) {
      const V = byView[k]; if (V.length < 3) continue;
      const M = [[1e-9, 0, 0], [0, 1e-9, 0], [0, 0, 1e-9]], r = [0, 0, 0];
      let syy = 1e-9, sy = 0, sv = 0, syv = 0, m = 0;
      for (const o of V) {
        const j = slot.get(o.i)!, f = [X[j], Z[j], 1], w = o.w;
        for (let p = 0; p < 3; p++) { r[p] += w * f[p] * o.u; for (let q = 0; q < 3; q++) M[p][q] += w * f[p] * f[q]; }
        syy += w * Y[j] * Y[j]; sy += w * Y[j]; sv += w * o.v; syv += w * Y[j] * o.v; m += w;
      }
      const sol = solveDense(M, r); if (sol) { a[k] = sol[0]; b[k] = sol[1]; tx[k] = sol[2]; }
      // v = −s·Y + ty
      const det = syy * m - sy * sy;
      if (Math.abs(det) > 1e-12) { s[k] = -(syv * m - sy * sv) / det; ty[k] = (sv + s[k] * sy) / m; }
    }
    const es = wobs.map((o) => { const j = slot.get(o.i)!; return Math.hypot(a[o.k] * X[j] + b[o.k] * Z[j] + tx[o.k] - o.u, -s[o.k] * Y[j] + ty[o.k] - o.v); });
    // rms over the inlying 90% (what the multi-start compares), weights from the residuals
    const sorted = Float64Array.from(es).sort(), keep = Math.max(1, Math.floor(0.9 * sorted.length));
    for (let q = 0; q < keep; q++) { err += sorted[q] * sorted[q]; cnt++; }
    if (it >= 4) { const sc = 3 * sorted[sorted.length >> 1] + 1e-6; wobs.forEach((o, q) => { const e = es[q] / sc; o.w = 1 / (1 + e * e); }); }
    const nr = Math.sqrt(err / Math.max(1, cnt));
    if (Math.abs(rms - nr) < 1e-10 * Math.max(1, nr) && it > 10) { rms = nr; break; }
    rms = nr;
  }
  return { X, Z, Y, a, b, tx, s, ty, rms };
}

/** Make every view a scaled rotation (|(a,b)| = s): find Q with (a,b)·Q·Qᵀ·(a,b)ᵀ = s². */
function metricUpgrade(o: Ortho): { ok: boolean; theta: number[] } {
  const K = o.a.length, M: number[][] = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], r = [0, 0, 0];
  for (let k = 0; k < K; k++) {
    const f = [o.a[k] * o.a[k], 2 * o.a[k] * o.b[k], o.b[k] * o.b[k]], y = o.s[k] * o.s[k];
    for (let p = 0; p < 3; p++) { r[p] += f[p] * y; for (let q = 0; q < 3; q++) M[p][q] += f[p] * f[q]; }
  }
  const L = solveDense(M, r);
  let l11 = 1, l12 = 0, l22 = 1, ok = false;
  if (L && L[0] > 0 && L[0] * L[2] - L[1] * L[1] > 0) { [l11, l12, l22] = L; ok = true; }
  // Q = chol(L) lower: [[q11,0],[q21,q22]]
  const q11 = Math.sqrt(l11), q21 = l12 / q11, q22 = Math.sqrt(Math.max(1e-12, l22 - q21 * q21));
  const theta: number[] = [];
  for (let k = 0; k < K; k++) { const A = o.a[k] * q11 + o.b[k] * q21, B = o.b[k] * q22; theta.push(Math.atan2(-B, A)); o.a[k] = A; o.b[k] = B; }
  // (X,Z) ← Q⁻¹(X,Z)
  for (let j = 0; j < o.X.length; j++) { const x = o.X[j] / q11; o.Z[j] = (o.Z[j] - q21 * x) / q22; o.X[j] = x; }
  return { ok, theta };
}

// ---------------------------------------------------------------------------------------------
// 2. perspective bundle adjustment

type BAState = { cams: Cam[]; f: number; P: Float64Array /* 3n */ };

function project(c: Cam, f: number, P: number[]): { u: number; v: number; z: number; Xr: number[] } {
  const Xr = mv(c.R, P), x = Xr[0] + c.t[0], y = Xr[1] + c.t[1], z = Xr[2] + c.t[2];
  return { u: (f * x) / z, v: (f * y) / z, z, Xr };
}

function baCost(st: BAState, obs: Obs[], slot: Map<number, number>, huber: number, f0: number, fSig: number): number {
  let c = 0;
  for (const o of obs) {
    const j = slot.get(o.i)!, P = [st.P[3 * j], st.P[3 * j + 1], st.P[3 * j + 2]];
    const p = project(st.cams[o.k], st.f, P);
    if (p.z <= 1e-6) { c += 1e6 * huber * huber; continue; }
    const e = Math.hypot(p.u - o.u, p.v - o.v);
    c += e <= huber ? e * e : 2 * huber * e - huber * huber;
  }
  // weak prior on the focal length, in measurement units (one observation's worth at 1σ)
  return c + (huber * (st.f - f0) / fSig) ** 2;
}

function bundleAdjust(st0: BAState, obs: Obs[], leds: number[], K: number, o: { iters?: number; huber: number; f0: number; fSig: number }): { st: BAState; cost: number } {
  const slot = new Map(leds.map((i, j) => [i, j])), n = leds.length, G = 6 * K + 1;
  let st: BAState = { cams: st0.cams.map((c) => ({ R: c.R.slice(), t: c.t.slice() })), f: st0.f, P: st0.P.slice() };
  let cost = baCost(st, obs, slot, o.huber, o.f0, o.fSig), lambda = 1e-3;
  const byLed: Obs[][] = leds.map(() => []); for (const ob of obs) byLed[slot.get(ob.i)!].push(ob);
  for (let it = 0; it < (o.iters ?? 60); it++) {
    // Build normal equations
    const U = Array.from({ length: G }, () => new Float64Array(G)), eg = new Float64Array(G);
    const V: number[][] = [], ep: number[][] = [];
    const Wb: { k: number; B: number[] /* 6×3 */ ; Bf: number[] /* 1×3 */ }[][] = [];
    const ff = 6 * K;
    for (let j = 0; j < n; j++) {
      const Vj = new Array(9).fill(0), ej = [0, 0, 0], wl = new Map<number, { k: number; B: number[]; Bf: number[] }>();
      const P = [st.P[3 * j], st.P[3 * j + 1], st.P[3 * j + 2]];
      for (const ob of byLed[j]) {
        const c = st.cams[ob.k], p = project(c, st.f, P);
        if (p.z <= 1e-6) continue;
        const ru = p.u - ob.u, rv = p.v - ob.v, e = Math.hypot(ru, rv), w = e <= o.huber ? 1 : o.huber / e;
        const x = p.Xr[0] + c.t[0], y = p.Xr[1] + c.t[1], z = p.z, f = st.f;
        const Ju = [f / z, 0, (-f * x) / (z * z)], Jv = [0, f / z, (-f * y) / (z * z)];
        // d Xc / dω = −[Xr]×
        const Xr = p.Xr, dW = [[0, Xr[2], -Xr[1]], [-Xr[2], 0, Xr[0]], [Xr[1], -Xr[0], 0]];
        const cu: number[] = new Array(6), cv: number[] = new Array(6);
        for (let q = 0; q < 3; q++) { cu[q] = Ju[0] * dW[0][q] + Ju[1] * dW[1][q] + Ju[2] * dW[2][q]; cv[q] = Jv[0] * dW[0][q] + Jv[1] * dW[1][q] + Jv[2] * dW[2][q]; }
        for (let q = 0; q < 3; q++) { cu[3 + q] = Ju[q]; cv[3 + q] = Jv[q]; }
        const fu = x / z, fv = y / z;
        // dXc/dP = R → du/dP = Ju·R
        const pu = [0, 1, 2].map((q) => Ju[0] * c.R[q] + Ju[1] * c.R[3 + q] + Ju[2] * c.R[6 + q]);
        const pv = [0, 1, 2].map((q) => Jv[0] * c.R[q] + Jv[1] * c.R[3 + q] + Jv[2] * c.R[6 + q]);
        const base = 6 * ob.k;
        const gi = [base, base + 1, base + 2, base + 3, base + 4, base + 5, ff];
        const gu = [...cu, fu], gv = [...cv, fv];
        for (let a = 0; a < 7; a++) {
          eg[gi[a]] -= w * (gu[a] * ru + gv[a] * rv);
          for (let b = 0; b < 7; b++) U[gi[a]][gi[b]] += w * (gu[a] * gu[b] + gv[a] * gv[b]);
        }
        for (let a = 0; a < 3; a++) { ej[a] -= w * (pu[a] * ru + pv[a] * rv); for (let b = 0; b < 3; b++) Vj[a * 3 + b] += w * (pu[a] * pu[b] + pv[a] * pv[b]); }
        let blk = wl.get(ob.k); if (!blk) { blk = { k: ob.k, B: new Array(18).fill(0), Bf: [0, 0, 0] }; wl.set(ob.k, blk); }
        for (let a = 0; a < 6; a++) for (let b = 0; b < 3; b++) blk.B[a * 3 + b] += w * (gu[a] * pu[b] + gv[a] * pv[b]);
        for (let b = 0; b < 3; b++) blk.Bf[b] += w * (fu * pu[b] + fv * pv[b]);
      }
      V.push(Vj); ep.push(ej); Wb.push([...wl.values()]);
    }
    const pw = (o.huber / o.fSig) ** 2;
    U[ff][ff] += pw; eg[ff] -= pw * (st.f - o.f0);
    // LM loop
    let improved = false;
    for (let tries = 0; tries < 8 && !improved; tries++) {
      const S = U.map((r) => Array.from(r)), rhs = Array.from(eg);
      for (let g = 0; g < G; g++) S[g][g] += lambda * (U[g][g] + 1e-9) + 1e-12;
      const Vinv: (number[] | null)[] = [];
      for (let j = 0; j < n; j++) {
        const Vd = V[j].slice(); for (let a = 0; a < 3; a++) Vd[a * 4] += lambda * (V[j][a * 4] + 1e-9) + 1e-12;
        const vi = inv3(Vd); Vinv.push(vi); if (!vi) continue;
        // rows of W_j as (global index, 3-vector)
        const rows: { g: number; w: number[] }[] = [];
        for (const blk of Wb[j]) { for (let a = 0; a < 6; a++) rows.push({ g: 6 * blk.k + a, w: blk.B.slice(a * 3, a * 3 + 3) }); }
        const wf = [0, 0, 0]; for (const blk of Wb[j]) for (let b = 0; b < 3; b++) wf[b] += blk.Bf[b];
        rows.push({ g: ff, w: wf });
        const WVi = rows.map((r) => mtv(vi, r.w));   // (W Vinv) row = Vinvᵀ w = Vinv w (sym)
        const ve = mv(vi, ep[j]);
        for (let p = 0; p < rows.length; p++) {
          rhs[rows[p].g] -= dot3(rows[p].w, ve);
          for (let q = 0; q < rows.length; q++) S[rows[p].g][rows[q].g] -= dot3(WVi[p], rows[q].w);
        }
      }
      const dg = solveDense(S, rhs);
      if (!dg) { lambda *= 10; continue; }
      const nst: BAState = { cams: st.cams.map((c, k) => ({ R: mm(rodrigues(dg.slice(6 * k, 6 * k + 3)), c.R), t: [c.t[0] + dg[6 * k + 3], c.t[1] + dg[6 * k + 4], c.t[2] + dg[6 * k + 5]] })), f: st.f + dg[ff], P: st.P.slice() };
      for (let j = 0; j < n; j++) {
        const vi = Vinv[j]; if (!vi) continue;
        const r = ep[j].slice();
        for (const blk of Wb[j]) for (let a = 0; a < 6; a++) for (let b = 0; b < 3; b++) r[b] -= blk.B[a * 3 + b] * dg[6 * blk.k + a];
        for (const blk of Wb[j]) for (let b = 0; b < 3; b++) r[b] -= blk.Bf[b] * dg[ff];
        const d = mv(vi, r);
        nst.P[3 * j] += d[0]; nst.P[3 * j + 1] += d[1]; nst.P[3 * j + 2] += d[2];
      }
      const nc = nst.f > 0.05 ? baCost(nst, obs, slot, o.huber, o.f0, o.fSig) : Infinity;
      if (nc < cost) { improved = true; const rel = (cost - nc) / cost; st = nst; cost = nc; lambda = Math.max(1e-7, lambda / 3); if (rel < 1e-7) return { st, cost }; }
      else lambda *= 4;
    }
    if (!improved) break;
  }
  return { st, cost };
}

/** Linear-ish triangulation refinement of one LED given fixed cameras (Gauss–Newton). */
function triangulate(cams: Cam[], f: number, ob: Obs[], P0: number[]): number[] {
  let P = P0.slice();
  for (let it = 0; it < 15; it++) {
    const H = new Array(9).fill(1e-9), g = [0, 0, 0];
    for (const o of ob) {
      const c = cams[o.k], p = project(c, f, P); if (p.z <= 1e-6) continue;
      const x = p.Xr[0] + c.t[0], y = p.Xr[1] + c.t[1], z = p.z;
      const Ju = [f / z, 0, (-f * x) / (z * z)], Jv = [0, f / z, (-f * y) / (z * z)];
      const pu = [0, 1, 2].map((q) => Ju[0] * c.R[q] + Ju[1] * c.R[3 + q] + Ju[2] * c.R[6 + q]);
      const pv = [0, 1, 2].map((q) => Jv[0] * c.R[q] + Jv[1] * c.R[3 + q] + Jv[2] * c.R[6 + q]);
      const ru = p.u - o.u, rv = p.v - o.v;
      for (let a = 0; a < 3; a++) { g[a] -= pu[a] * ru + pv[a] * rv; for (let b = 0; b < 3; b++) H[a * 3 + b] += pu[a] * pu[b] + pv[a] * pv[b]; }
    }
    const hi = inv3(H); if (!hi) break;
    const d = mv(hi, g); P = [P[0] + d[0], P[1] + d[1], P[2] + d[2]];
    if (Math.hypot(d[0], d[1], d[2]) < 1e-9) break;
  }
  return P;
}

// ---------------------------------------------------------------------------------------------
// main entry

export function reconstructTree(views: TreeView[], numLeds: number, opts: TreeOpts = {}): TreeRecon {
  const say = opts.onStatus ?? (() => {});
  const K = views.length;
  const fail = (reason: string): TreeRecon => ({ ok: false, reason, pts3: new Array(numLeds).fill(null), source: new Array(numLeds).fill(null), seenIn: new Array(numLeds).fill(0),
    unwrapped: new Array(numLeds).fill(null), cameras: [], focal: 0, rmsPx: 0, mirrorDecided: 'guess', mirrorRatio: 1, thetaDeg: [] });
  if (K < 3) return fail('need at least 3 scans from different angles');
  // observations, principal point at the image centre
  const allObs: Obs[] = [];
  const seenIn = new Array(numLeds).fill(0);
  views.forEach((v, k) => {
    const cy = (v.aspect ?? 9 / 16) / 2;
    v.points.forEach((p, i) => { if (p && i < numLeds && Number.isFinite(p.x) && Number.isFinite(p.y)) { allObs.push({ k, i, u: p.x - 0.5, v: p.y - cy }); seenIn[i]++; } });
  });
  const perView = Array.from({ length: K }, (_, k) => allObs.filter((o) => o.k === k).length);
  if (perView.some((c) => c < 6)) return fail(`scan ${perView.findIndex((c) => c < 6) + 1} found too few LEDs`);
  let leds = [...Array(numLeds).keys()].filter((i) => seenIn[i] >= 2);
  if (leds.length < 8) return fail('too few LEDs seen in two or more scans — overlap the scans more (smaller turns)');
  let obs = allObs.filter((o) => seenIn[o.i] >= 2);

  // ---- 1. orthographic init: try a few rotation steps, keep the best fit
  say('3D: initial fit…');
  let best: Ortho | null = null;
  for (const stepDeg of [20, 30, 45, 60, 90, 120]) {
    for (const jitter of [0, 1]) {
      const th = Array.from({ length: K }, (_, k) => (k * stepDeg * Math.PI) / 180 + (jitter ? 0.3 * Math.sin(k * 2.3) : 0));
      const r = orthoALS(obs, K, leds, th);
      if (!best || r.rms < best.rms) best = r;
    }
  }
  const ortho = best!;
  const mu = metricUpgrade(ortho);
  if (!mu.ok) say('3D: metric upgrade was degenerate — views may not be spread around the tree');

  // ---- 2. perspective BA for both mirror hypotheses
  const f0 = opts.focal ?? 0.8;
  const slot = (ls: number[]) => new Map(ls.map((i, j) => [i, j]));
  const makeState = (mirror: boolean): BAState => {
    const sl = slot(leds);
    const cams: Cam[] = [];
    // Ortho model: u = s·(X cosθ − Z sinθ) + tx, v = −s·Y + ty — exactly BASE·rotY(−θ) scaled by s,
    // so a camera at depth f0/s with t = (tx/s, ty/s, f0/s) reproduces it near the tree's centre.
    // The mirror image is (θ, Z) → (−θ, −Z): identical orthographically, different in perspective.
    for (let k = 0; k < K; k++) {
      const th = mirror ? -mu.theta[k] : mu.theta[k];
      const s = Math.max(1e-3, Math.abs(ortho.s[k]));
      cams.push({ R: mm(BASE, rotY(-th)), t: [ortho.tx[k] / s, ortho.ty[k] / s, f0 / s] });
    }
    const P = new Float64Array(3 * leds.length);
    for (const [, j] of sl) { P[3 * j] = ortho.X[j]; P[3 * j + 1] = ortho.Y[j]; P[3 * j + 2] = mirror ? -ortho.Z[j] : ortho.Z[j]; }
    return { cams, f: f0, P };
  };
  // Measurement noise scale: a decoded centroid is good to ~0.1–0.3 px of a 320–512 px frame.
  const huber = 2.5e-3;
  say('3D: refining with perspective…');
  const fits = [false, true].map((mirror) => {
    let st = makeState(mirror);
    // re-triangulate under the perspective cameras before BA (cheap, gets P consistent with cams)
    const sl = slot(leds), byLed: Obs[][] = leds.map(() => []); for (const o of obs) byLed[sl.get(o.i)!].push(o);
    for (let j = 0; j < leds.length; j++) { const p = triangulate(st.cams, st.f, byLed[j], [st.P[3 * j], st.P[3 * j + 1], st.P[3 * j + 2]]); st.P[3 * j] = p[0]; st.P[3 * j + 1] = p[1]; st.P[3 * j + 2] = p[2]; }
    return bundleAdjust(st, obs, leds, K, { huber, f0, fSig: 0.6 * f0, iters: 80 });
  });
  // ---- 3. mirror decision: compare the two fits on observations both call inliers (a misread
  // code costs both hypotheses the same and would only dilute the ratio)
  const resid = (s: BAState, ob: Obs[], ls: number[]) => { const sl = slot(ls); return ob.map((o) => { const j = sl.get(o.i)!; const p = project(s.cams[o.k], s.f, [s.P[3 * j], s.P[3 * j + 1], s.P[3 * j + 2]]); return p.z > 0 ? Math.hypot(p.u - o.u, p.v - o.v) : Infinity; }); };
  const [r0, r1] = fits.map((f) => resid(f.st, obs, leds));
  const thrM = 6 * Math.min(median(r0), median(r1)) + 1e-9;
  let c0 = 0, c1 = 0;
  for (let q = 0; q < obs.length; q++) if (r0[q] < thrM && r1[q] < thrM) { c0 += r0[q] * r0[q]; c1 += r1[q] * r1[q]; }
  let pick = c0 <= c1 ? 0 : 1;
  const ratio = Math.max(c0, c1) / Math.max(1e-300, Math.min(c0, c1));
  let decided: TreeRecon['mirrorDecided'] = 'fit';
  const thetaOf = (st: BAState) => st.cams.map((c) => { const C = mtv(c.R, c.t).map((x) => -x); return Math.atan2(C[0], C[2]); });
  if (ratio < 1.25) {
    const dir = opts.direction ?? 0;
    if (dir) {
      // +1 = the camera moved to its right = θ increasing (see BASE/rotY: θ>0 moves the camera toward +X, its right)
      const sgn = (st: BAState) => { const th = thetaOf(st); let s = 0; for (let k = 1; k < K; k++) s += Math.sign(wrapPi(th[k] - th[k - 1])); return s; };
      pick = Math.sign(sgn(fits[0].st)) === dir ? 0 : Math.sign(sgn(fits[1].st)) === dir ? 1 : pick;
      decided = 'direction';
    } else decided = 'guess';
  }
  let st = fits[pick].st;

  // ---- 4. outliers: drop observations far off the fit, re-run
  {
    const r = resid(st, obs, leds), med = median(r), thr = Math.max(6 * med, 4e-3);
    const keep = obs.filter((_, q) => r[q] <= thr);
    if (keep.length < obs.length) {
      const cnt = new Map<number, number>(); for (const o of keep) cnt.set(o.i, (cnt.get(o.i) ?? 0) + 1);
      const leds2 = leds.filter((i) => (cnt.get(i) ?? 0) >= 2), sl0 = slot(leds);
      const P = new Float64Array(3 * leds2.length);
      leds2.forEach((i, j) => { const q = sl0.get(i)!; P[3 * j] = st.P[3 * q]; P[3 * j + 1] = st.P[3 * q + 1]; P[3 * j + 2] = st.P[3 * q + 2]; });
      obs = keep.filter((o) => (cnt.get(o.i) ?? 0) >= 2); leds = leds2;
      st = bundleAdjust({ cams: st.cams, f: st.f, P }, obs, leds, K, { huber, f0, fSig: 0.6 * f0, iters: 40 }).st;
    }
  }
  const rFinal = resid(st, obs, leds);
  const rms = Math.sqrt(rFinal.reduce((a, e) => a + e * e, 0) / Math.max(1, rFinal.length));

  // ---- 5. trunk frame: start from the camera orbit plane's normal, then fit the trunk (fitTrunk)
  const centers = st.cams.map((c) => mtv(c.R, c.t).map((x) => -x));
  const camUp = st.cams.map((c) => mtv(c.R, [0, -1, 0]));
  const meanUp = norm3(camUp.reduce((a, u) => [a[0] + u[0], a[1] + u[1], a[2] + u[2]], [0, 0, 0]));
  let up = meanUp;
  {
    const m = centers.reduce((a, c) => [a[0] + c[0] / K, a[1] + c[1] / K, a[2] + c[2] / K], [0, 0, 0]);
    const S = new Array(9).fill(0);
    for (const c of centers) { const d = [c[0] - m[0], c[1] - m[1], c[2] - m[2]]; for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) S[a * 3 + b] += d[a] * d[b]; }
    const e = eigSym3(S);
    // plane is well defined if the cameras spread in two directions (≥ ~40° of orbit)
    if (e.val[1] > 0.02 * e.val[2] && e.val[1] > 25 * Math.max(0, e.val[0])) {
      let nrm = norm3(e.vec[0]); if (dot3(nrm, meanUp) < 0) nrm = nrm.map((x) => -x);
      if (dot3(nrm, meanUp) > Math.cos((35 * Math.PI) / 180)) up = nrm;   // trust it unless absurd
    }
  }
  const sl = slot(leds);
  const Pw = (j: number) => [st.P[3 * j], st.P[3 * j + 1], st.P[3 * j + 2]];
  const trunk = fitTrunk(leds.map((_, j) => Pw(j)), up);
  up = trunk.up;
  const { origin, hLo, hHi } = trunk;
  const scale = 1 / Math.max(1e-9, hHi - hLo);
  // horizontal axes: front = toward the first camera, right = that camera's right
  const toCam0 = [centers[0][0] - origin[0], centers[0][1] - origin[1], centers[0][2] - origin[2]];
  const front = norm3(toCam0.map((x, q) => x - dot3(toCam0, up) * up[q]));
  const right = cross3(up, front);   // seen from the front camera: up × (toward camera) points to its right
  const cam0Right = mtv(st.cams[0].R, [1, 0, 0]);
  const sideSign = dot3(right, cam0Right) >= 0 ? 1 : -1;
  const toTree = (p: number[]): P3 => { const d = [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]]; return { x: sideSign * dot3(d, right) * scale, y: dot3(d, up) * scale, z: dot3(d, front) * scale }; };

  // ---- 6. every LED: triangulated, on its single ray, or interpolated
  const pts3: (P3 | null)[] = new Array(numLeds).fill(null), source: (LedSource | null)[] = new Array(numLeds).fill(null);
  for (const [i, j] of sl) { pts3[i] = toTree(Pw(j)); source[i] = 'tri'; }
  const fromTree = (p: P3) => { const d = [sideSign * p.x / scale, p.y / scale, p.z / scale]; return [origin[0] + right[0] * d[0] + up[0] * d[1] + front[0] * d[2], origin[1] + right[1] * d[0] + up[1] * d[1] + front[1] * d[2], origin[2] + right[2] * d[0] + up[2] * d[1] + front[2] * d[2]]; };
  fillAlongStrand(pts3, source, numLeds);
  // An LED seen in just one scan: we know the line it lies on (its camera ray), so take the point on
  // that ray nearest its along-the-string guess.
  for (const o of allObs) {
    if (seenIn[o.i] !== 1 || source[o.i] !== 'interp') continue;
    const c = st.cams[o.k], C = centers[o.k];
    const dirc = norm3(mtv(c.R, [o.u / st.f, o.v / st.f, 1]));
    const g = fromTree(pts3[o.i]!), tq = dot3([g[0] - C[0], g[1] - C[1], g[2] - C[2]], dirc);
    if (tq <= 0) continue;
    const onRay = toTree([C[0] + dirc[0] * tq, C[1] + dirc[1] * tq, C[2] + dirc[2] * tq]), gp = pts3[o.i]!;
    // the ray only refines the guess; if it passes far from it, one of them is wrong — keep the guess
    if (Math.hypot(onRay.x - gp.x, onRay.y - gp.y, onRay.z - gp.z) > 0.08) continue;
    pts3[o.i] = onRay; source[o.i] = 'ray';
  }
  const unwrapped = pts3.map((p) => (p ? unwrapPoint(p) : null));
  const cameras = centers.map((C, k) => {
    const c = st.cams[k], conv = (v: number[]) => { const p = toTree([origin[0] + v[0], origin[1] + v[1], origin[2] + v[2]]); return p; };
    return { center: toTree(C), right: conv(mtv(c.R, [1, 0, 0])), up: conv(mtv(c.R, [0, -1, 0])), forward: conv(mtv(c.R, [0, 0, 1])) };
  });
  const th0 = cameras.map((c) => Math.atan2(c.center.x, c.center.z));
  const placed = pts3.filter(Boolean).length;
  return {
    ok: placed > 0, reason: `placed ${placed}/${numLeds} LEDs (${leds.length} triangulated) from ${K} scans`,
    pts3, source, seenIn, unwrapped, cameras, focal: st.f, rmsPx: rms * 1000,
    mirrorDecided: decided, mirrorRatio: ratio, thetaDeg: th0.map((t) => (wrapPi(t - th0[0]) * 180) / Math.PI),
  };
}

/**
 * Give every LED the scans missed a position, assuming the LEDs are one string: LED i sits between
 * i−1 and i+1. Gaps are interpolated in cylindrical coordinates round the trunk (angle, height,
 * distance from the trunk), not along a straight line — a run hidden behind the tree goes round the
 * back, as the string does, instead of through the middle. Which way round, and how many times, is
 * chosen so the gap's LEDs keep the spacing and winding direction of the string around it. LEDs
 * before the first / after the last one found continue the string's local direction.
 */
function fillAlongStrand(pts3: (P3 | null)[], source: (LedSource | null)[], n: number): void {
  const known = [...Array(n).keys()].filter((i) => pts3[i]);
  if (!known.length) return;
  const cyl = (p: P3) => ({ t: Math.atan2(p.x, p.z), h: p.y, r: Math.hypot(p.x, p.z) });
  const fromCyl = (t: number, h: number, r: number): P3 => ({ x: r * Math.sin(t), y: h, z: r * Math.cos(t) });
  if (known.length === 1) { for (let i = 0; i < n; i++) if (!pts3[i]) { pts3[i] = { ...pts3[known[0]]! }; source[i] = 'interp'; } return; }
  // the string's typical step: angle per LED (signed: winding direction) and length per LED
  const steps: number[] = [], lens: number[] = [];
  for (let q = 0; q + 1 < known.length; q++) {
    const a = known[q], b = known[q + 1]; if (b !== a + 1) continue;
    const A = pts3[a]!, B = pts3[b]!;
    lens.push(Math.hypot(A.x - B.x, A.y - B.y, A.z - B.z));
    steps.push(wrapPi(cyl(B).t - cyl(A).t));
  }
  const len = median(lens) || 0.02;
  // local winding direction near index i: sum of signed angle steps among nearby known pairs
  const windAt = (i: number) => { let s = 0; for (let q = 0; q + 1 < known.length; q++) { const a = known[q], b = known[q + 1]; if (b === a + 1 && Math.abs(a - i) < 15) s += wrapPi(cyl(pts3[b]!).t - cyl(pts3[a]!).t); } return s; };
  const globalWind = Math.sign(steps.reduce((a, x) => a + x, 0)) || 1;
  // gaps between known LEDs
  for (let q = 0; q + 1 < known.length; q++) {
    const a = known[q], b = known[q + 1], m = b - a; if (m < 2) continue;
    const A = cyl(pts3[a]!), B = cyl(pts3[b]!);
    const rAvg = Math.max(0.02, (A.r + B.r) / 2);
    const dir = Math.sign(windAt((a + b) / 2)) || globalWind;
    // how far round the string should go: its length over the gap, as angle at this radius
    const vert = Math.abs(B.h - A.h), horiz = Math.sqrt(Math.max(0, (m * len) ** 2 - vert * vert)) / rAvg;
    const base = wrapPi(B.t - A.t);
    let best = base, bestErr = Infinity;
    for (let k = -3; k <= 3; k++) {
      const d = base + 2 * Math.PI * k;
      // prefer the winding direction; within it, the turn count matching the string's length
      const err = Math.abs(Math.abs(d) - horiz) + (Math.sign(d) !== dir && Math.abs(d) > 0.3 ? 2 * Math.PI : 0);
      if (err < bestErr) { bestErr = err; best = d; }
    }
    for (let i = a + 1; i < b; i++) {
      const t = (i - a) / m;
      pts3[i] = fromCyl(A.t + best * t, A.h + (B.h - A.h) * t, A.r + (B.r - A.r) * t); source[i] = 'interp';
    }
  }
  const kc = known.map((i) => cyl(pts3[i]!));
  const hMin = Math.min(...kc.map((c) => c.h)), hMax = Math.max(...kc.map((c) => c.h)), rMax = Math.max(...kc.map((c) => c.r));
  // ends: carry on in the direction of the nearest few known LEDs (angle, height, radius per LED)
  const extend = (from: number, to: number, stepIdx: number) => {
    const idx = known.slice(stepIdx > 0 ? -4 : 0, stepIdx > 0 ? undefined : 4);
    const f = idx[0], l = idx[idx.length - 1];
    const F = cyl(pts3[f]!), L = cyl(pts3[l]!), span = Math.max(1, l - f);
    const dt = wrapPi(L.t - F.t) / span, dh = (L.h - F.h) / span, dr = (L.r - F.r) / span;
    const E = stepIdx > 0 ? L : F;
    // never beyond the tree the found LEDs span (a long run extrapolated would wander off it)
    for (let i = from; i !== to; i += stepIdx) {
      const k = i - (stepIdx > 0 ? l : f);
      const h = Math.min(hMax, Math.max(hMin, E.h + dh * k)), r = Math.min(rMax, Math.max(0, E.r + dr * k));
      pts3[i] = fromCyl(E.t + dt * k, h, r); source[i] = 'interp';
    }
  };
  if (known[0] > 0) extend(known[0] - 1, -1, -1);
  if (known[known.length - 1] < n - 1) extend(known[known.length - 1] + 1, n, 1);
}

/**
 * The trunk: a line, and the foliage a cone round it. Fit (Huber Gauss–Newton) the axis's position
 * and tilt plus radius = α + β·height to the LEDs' distances from it, starting from `up0` through the
 * LED cloud's slice centroids. The camera orbit gives a good but not exact `up0` (a handheld phone
 * wanders up and down); slice centroids alone are biased whenever a slice holds part of a spiral turn.
 */
function fitTrunk(P: number[][], up0: number[]): { up: number[]; origin: number[]; hLo: number; hHi: number } {
  let up = up0.slice();
  let origin = [0, 0, 0], hLo = 0, hHi = 1;
  for (let round = 0; round < 3; round++) {
    const hs = P.map((p) => dot3(p, up)), hsS = [...hs].sort((a, b) => a - b), n = P.length;
    hLo = hsS[Math.floor(0.01 * (n - 1))]; hHi = hsS[Math.ceil(0.99 * (n - 1))];
    const span = Math.max(1e-9, hHi - hLo);
    const e1 = norm3(cross3(up, Math.abs(up[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1])), e2 = cross3(up, e1);
    const q = P.map((p, m) => [dot3(p, e1), dot3(p, e2), (hs[m] - hLo) / span]);
    // start: median of height-slice centroids
    const cs: number[][] = [];
    for (let k = 0; k < 8; k++) {
      const inS = q.filter((p) => p[2] >= k / 8 && p[2] < (k + 1) / 8);
      if (inS.length >= 4) cs.push([inS.reduce((a, p) => a + p[0], 0) / inS.length, inS.reduce((a, p) => a + p[1], 0) / inS.length]);
    }
    let o1 = median(cs.map((c) => c[0])), o2 = median(cs.map((c) => c[1])), t1 = 0, t2 = 0, be = 0;
    let al = median(q.map((p) => Math.hypot(p[0] - o1, p[1] - o2)));
    for (let it = 0; it < 40; it++) {
      const H = Array.from({ length: 6 }, () => new Array(6).fill(0)), g = new Array(6).fill(0);
      const dx = q.map((p) => p[0] - o1 - t1 * p[2]), dy = q.map((p) => p[1] - o2 - t2 * p[2]);
      const rs = q.map((p, m) => Math.hypot(dx[m], dy[m]) - (al + be * p[2]));
      const sc = 1.5 * median(rs.map(Math.abs)) + 1e-12;
      q.forEach((p, m) => {
        const d = Math.hypot(dx[m], dy[m]) || 1e-12, r = rs[m], w = Math.abs(r) <= sc ? 1 : sc / Math.abs(r);
        const ux = dx[m] / d, uy = dy[m] / d;
        const J = [-ux, -uy, -ux * p[2], -uy * p[2], -1, -p[2]];
        for (let a = 0; a < 6; a++) { g[a] -= w * J[a] * r; for (let b = 0; b < 6; b++) H[a][b] += w * J[a] * J[b]; }
      });
      for (let a = 0; a < 6; a++) H[a][a] = H[a][a] * 1.001 + 1e-12;
      const d = solveDense(H, g); if (!d) break;
      o1 += d[0]; o2 += d[1]; t1 += d[2]; t2 += d[3]; al += d[4]; be += d[5];
      if (Math.hypot(d[0], d[1], d[2], d[3]) < 1e-8 * (Math.abs(al) + 1e-9)) break;
    }
    // tilt is horizontal drift per unit of normalised height → a direction in world units
    const tilt = Math.hypot(t1, t2) / span;
    origin = [e1[0] * o1 + e2[0] * o2 + up[0] * hLo, e1[1] * o1 + e2[1] * o2 + up[1] * hLo, e1[2] * o1 + e2[2] * o2 + up[2] * hLo];
    if (!(tilt < 0.4) || tilt < 1e-4) break;   // > ~22°: not a believable trunk; tiny: done
    up = norm3([up[0] * span + e1[0] * t1 + e2[0] * t2, up[1] * span + e1[1] * t1 + e2[1] * t2, up[2] * span + e1[2] * t1 + e2[2] * t2]);
  }
  return { up, origin, hLo, hHi };
}

/** Trunk-frame point → turns around the trunk (0.5 = facing the first scan), height (0 top … 1 bottom). */
export function unwrapPoint(p: P3): Unwrapped {
  const a = Math.atan2(p.x, p.z) / (2 * Math.PI) + 0.5;
  return { a: a >= 1 ? a - 1 : a, h: 1 - p.y, r: Math.hypot(p.x, p.z) };
}

export type UnwrapOpts = {
  /** Cells per LED (default 3): more = truer spacing, fewer collisions, more render memory. */
  density?: number;
  cols?: number; rows?: number;
  /** Shift the seam by this many turns (0..1). The default puts the first scan's view in the middle. */
  seam?: number;
  mirror?: boolean;
  maxDim?: number;
};

/** Rasterise unwrapped LEDs into a ledmap whose columns cover exactly one turn (so x wraps seamlessly). */
export function unwrapLedmap(u: (Unwrapped | null)[], o: UnwrapOpts = {}): Ledmap {
  const real = u.map((p, i) => ({ p, i })).filter((e): e is { p: Unwrapped; i: number } => !!e.p);
  if (!real.length) return { width: 0, height: 0, map: [] };
  const maxDim = o.maxDim ?? 256;
  // height range from robust percentiles: one stray point mustn't stretch every row (outside → edge rows)
  const hs = real.map((e) => e.p.h).sort((x, y) => x - y), nq = hs.length - 1;
  const hMin = hs[Math.floor(0.005 * nq)], hMax = hs[Math.ceil(0.995 * nq)], span = Math.max(1e-6, hMax - hMin);
  // aspect = circumference at the typical radius ÷ height span
  const rMed = Math.max(0.02, median(real.map((e) => e.p.r)));
  const aspect = (2 * Math.PI * rMed) / span;
  const cells = (o.density ?? 3) * real.length;
  let rows = o.rows ?? Math.round(Math.sqrt(cells / aspect));
  let cols = o.cols ?? Math.round(rows * aspect);
  rows = Math.max(2, Math.min(maxDim, rows)); cols = Math.max(4, Math.min(maxDim, cols));
  const map = new Array(cols * rows).fill(-1);
  // place in order of confidence: nearest-to-cell-centre first so collisions push the worst fits
  const want = real.map((e) => {
    let a = e.p.a + (o.seam ?? 0); a -= Math.floor(a); if (o.mirror) a = (1 - a) % 1;
    const cx = a * cols, cy = ((e.p.h - hMin) / span) * (rows - 1);
    const c = Math.min(cols - 1, Math.floor(cx)), r = Math.min(rows - 1, Math.max(0, Math.round(cy)));
    return { i: e.i, c, r, d: Math.hypot(cx - (c + 0.5), cy - r) };
  }).sort((x, y) => x.d - y.d);
  for (const w of want) {
    let cell = w.r * cols + w.c;
    if (map[cell] >= 0) {
      let done = false;
      for (let rad = 1; rad < Math.max(cols, rows) && !done; rad++)
        for (let dy = -rad; dy <= rad && !done; dy++) for (let dx = -rad; dx <= rad && !done; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== rad) continue;
          const nr = w.r + dy; if (nr < 0 || nr >= rows) continue;
          const nc = (((w.c + dx) % cols) + cols) % cols;   // wraps around the trunk
          if (map[nr * cols + nc] < 0) { cell = nr * cols + nc; done = true; }
        }
    }
    map[cell] = w.i;
  }
  return { width: cols, height: rows, map };
}
