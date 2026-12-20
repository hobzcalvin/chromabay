// Virtual Christmas tree for the 3D auto-layout bench: a cone of foliage with a light strand on it,
// photographed from several angles. Produces, per view, where every LED lands in the image and how much
// of its light reaches the camera (foliage between it and the lens, the trunk, which way the bulb faces)
// — either as ready-made decoded points (fast mode) or as a 'projected' layout the synthetic camera in
// autoLayoutSim.ts renders and the real decoder reads (full mode).
import type { Pt, Ledmap } from './autoLayout';
import type { P3, TreeRecon, Unwrapped } from './tree3d';
import { unwrapLedmap, unwrapPoint } from './tree3d';

export type TreeStyle = 'spiral' | 'draped' | 'vertical' | 'random';
export type TreeSpec = {
  leds: number;
  style: TreeStyle;
  height?: number;        // m (default 2)
  baseR?: number;         // foliage radius at the bottom (default 0.6)
  topR?: number;          // at the top (default 0.04)
  depth?: [number, number];   // LEDs sit at this fraction of the local radius (default [0.65, 1.0])
  turns?: number;         // spiral: wraps bottom→top (default ~ leds/40)
  strands?: number;       // vertical: up/down runs (default 8)
  seed?: number;
};
export type CaptureSpec = {
  views: number;
  mode: 'turntable' | 'walk';   // fixed phone + tree turned in its stand, or walking round it handheld
  stepDeg?: number;             // nominal turn between views (default 360/views)
  stepJitterDeg?: number;       // how sloppy each turn is (default 8)
  direction?: 1 | -1;           // +1 = camera moves to its right (default +1)
  dist?: number;                // m from the trunk (default 3)
  camH?: number;                // phone height (default 1.3)
  aimH?: number;                // aims at this height on the trunk (default 1.0)
  focal?: number;               // in image widths (default 0.8)
  imgW?: number; imgH?: number; // processing resolution (default 512×288)
  handheld?: number;            // walk mode: per-view pose noise scale (default 1)
  foliage?: number;             // light's mean free path through foliage, m (default 0.12)
  seed?: number;
};
export type SimCam = { R: number[]; t: number[]; f: number };   // world→camera (x right, y down, z fwd), f in px
export type TreeView3 = { img: Pt[]; gain: number[]; blur: number[]; inFrame: boolean[] };

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
function gauss(r: () => number) { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }

const radiusAt = (t: TreeSpec, y: number) => { const H = t.height ?? 2, b = t.baseR ?? 0.6, top = t.topR ?? 0.04; const f = Math.min(1, Math.max(0, y / H)); return b + (top - b) * f; };
const FOLIAGE_Y0 = 0.25;   // the trunk is bare below this

/** LED positions on the tree, index order along the strand. World: y up, trunk on the y axis. */
export function generateTree(t: TreeSpec): P3[] {
  const r = mulberry32(t.seed ?? 1), H = t.height ?? 2, n = t.leds, [d0, d1] = t.depth ?? [0.65, 1.0];
  const pts: P3[] = [];
  const at = (y: number, ang: number, depth: number): P3 => { const R = radiusAt(t, y) * depth; return { x: R * Math.sin(ang), y, z: R * Math.cos(ang) }; };
  const yLo = FOLIAGE_Y0 + 0.05, yHi = H - 0.08;
  if (t.style === 'spiral') {
    const turns = t.turns ?? Math.max(3, n / 40);
    for (let i = 0; i < n; i++) { const f = i / (n - 1); pts.push(at(yLo + (yHi - yLo) * f, 2 * Math.PI * turns * f + gauss(r) * 0.05, d0 + (d1 - d0) * r())); }
  } else if (t.style === 'vertical') {
    const S = t.strands ?? 8, per = Math.ceil(n / S);
    for (let i = 0; i < n; i++) {
      const s = Math.floor(i / per), k = i % per, f = per > 1 ? k / (per - 1) : 0, up = s % 2 === 0;
      const y = yLo + (yHi - yLo) * (up ? f : 1 - f);
      pts.push(at(y, (2 * Math.PI * s) / S + gauss(r) * 0.06, d0 + (d1 - d0) * r()));
    }
  } else if (t.style === 'draped') {
    // How lights usually go on: start at the bottom, go round the tree in loose bands, climbing,
    // poking in and out of the branches. ~10 cm between bulbs.
    // Climb is drawn first and rescaled to span the tree, so the strand ends at the top.
    const climb: number[] = [0];
    for (let i = 1; i < n; i++) climb.push(Math.max(0, climb[i - 1] + 0.4 + 1.2 * r() + gauss(r) * 0.3));
    const cs = (yHi - yLo) / Math.max(1e-9, climb[n - 1]);
    let ang = r() * 6.28, dir = 1;
    for (let i = 0; i < n; i++) {
      const y = yLo + climb[i] * cs, R = radiusAt(t, y);
      ang += dir * (0.1 / Math.max(0.15, R)) * (0.6 + 0.8 * r());   // ~10 cm of arc
      if (r() < 0.01) dir = -dir;                     // occasionally doubles back
      pts.push(at(y, ang, d0 + (d1 - d0) * r()));
    }
  } else {
    for (let i = 0; i < n; i++) { const y = yLo + (yHi - yLo) * Math.sqrt(r()) ** 0.7; pts.push(at(Math.min(yHi, y), r() * 6.28, d0 + (d1 - d0) * r())); }
  }
  return pts;
}

/** Camera for view k. */
export function viewCamera(c: CaptureSpec, k: number): SimCam & { theta: number; center: P3 } {
  const r = mulberry32((c.seed ?? 1) * 7349 + k * 131 + 7);
  const W = c.imgW ?? 512, dir = c.direction ?? 1;
  const step = ((c.stepDeg ?? 360 / c.views) * Math.PI) / 180, jit = ((c.stepJitterDeg ?? 8) * Math.PI) / 180;
  const theta = k === 0 ? 0 : dir * (k * step + gauss(r) * jit);
  const hh = c.mode === 'walk' ? (c.handheld ?? 1) : 0;
  const D = (c.dist ?? 3) * (1 + 0.08 * hh * gauss(r)), Hc = (c.camH ?? 1.3) + 0.12 * hh * gauss(r);
  const center: P3 = { x: D * Math.sin(theta), y: Hc, z: D * Math.cos(theta) };
  // aim at the trunk (+ handheld aim error), then roll
  const aim = { x: 0.15 * hh * gauss(r), y: (c.aimH ?? 1.0) + 0.1 * hh * gauss(r), z: 0.15 * hh * gauss(r) };
  const fwd = norm([aim.x - center.x, aim.y - center.y, aim.z - center.z]);
  let right = norm(cross(fwd, [0, 1, 0])); let down = cross(fwd, right);
  const roll = ((c.mode === 'walk' ? 3 * hh : 0.7) * gauss(r) * Math.PI) / 180, cr = Math.cos(roll), sr = Math.sin(roll);
  const r2 = right.map((x, q) => cr * x + sr * down[q]), d2 = down.map((x, q) => -sr * right[q] + cr * x);
  right = r2; down = d2;
  const R = [...right, ...down, ...fwd];
  const C = [center.x, center.y, center.z];
  const t = [-(R[0] * C[0] + R[1] * C[1] + R[2] * C[2]), -(R[3] * C[0] + R[4] * C[1] + R[5] * C[2]), -(R[6] * C[0] + R[7] * C[1] + R[8] * C[2])];
  return { R, t, f: (c.focal ?? 0.8) * W, theta, center };
}
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a: number[]) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return a.map((x) => x / l); };

/** Where each LED lands in view k, and how much of its light gets there. */
export function projectView(tree: TreeSpec, pts: P3[], c: CaptureSpec, k: number): TreeView3 {
  const cam = viewCamera(c, k), W = c.imgW ?? 512, Hh = c.imgH ?? 288, lam = c.foliage ?? 0.12;
  const ir = mulberry32((tree.seed ?? 1) * 92821 + 5);   // fixed per tree: which way each bulb faces
  const facing = pts.map(() => norm([gauss(ir), gauss(ir) * 0.6, gauss(ir)]));
  const H = tree.height ?? 2;
  const img: Pt[] = [], gain: number[] = [], blur: number[] = [], inFrame: boolean[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], P = [p.x, p.y, p.z];
    const x = cam.R[0] * P[0] + cam.R[1] * P[1] + cam.R[2] * P[2] + cam.t[0];
    const y = cam.R[3] * P[0] + cam.R[4] * P[1] + cam.R[5] * P[2] + cam.t[1];
    const z = cam.R[6] * P[0] + cam.R[7] * P[1] + cam.R[8] * P[2] + cam.t[2];
    const u = W / 2 + (cam.f * x) / z, v = Hh / 2 + (cam.f * y) / z;
    img.push({ x: u, y: v });
    inFrame.push(z > 0 && u >= 2 && u <= W - 3 && v >= 2 && v <= Hh - 3);
    // foliage path from the LED toward the camera
    const C = cam.center, d = [C.x - p.x, C.y - p.y, C.z - p.z], L = Math.hypot(d[0], d[1], d[2]);
    const dn = d.map((q) => q / L);
    let path = 0, trunk = false; const STEP = 0.02;
    for (let s = STEP; s < Math.min(L, 2.6); s += STEP) {
      const q = [p.x + dn[0] * s, p.y + dn[1] * s, p.z + dn[2] * s], rq = Math.hypot(q[0], q[2]);
      if (q[1] < 0 || q[1] > H) continue;
      if (rq < 0.035 + 0.02 * (1 - q[1] / H)) trunk = true;
      if (q[1] >= FOLIAGE_Y0 && rq < radiusAt(tree, q[1])) path += STEP;
    }
    const trans = trunk ? 0 : Math.exp(-path / lam);
    const cosF = Math.max(0, facing[i][0] * dn[0] + facing[i][1] * dn[1] + facing[i][2] * dn[2]);
    gain.push(trans * (0.35 + 0.65 * cosF));
    blur.push(1 + 2.5 * (1 - trans));      // light scattered by needles arrives as a wider glow
  }
  return { img, gain, blur, inFrame };
}

/** Fast mode: what a perfect decoder would report for view k (seen = bright enough, in frame). */
export function fastObservations(v: TreeView3, c: CaptureSpec, o: { seed?: number; noisePx?: number; minGain?: number; outlierRate?: number } = {}): (Pt | null)[] {
  const r = mulberry32((o.seed ?? 1) * 4093 + 3), W = c.imgW ?? 512, Hh = c.imgH ?? 288, nz = o.noisePx ?? 0.35;
  return v.img.map((p, i) => {
    if (!v.inFrame[i] || v.gain[i] < (o.minGain ?? 0.12)) return null;
    if (o.outlierRate && r() < o.outlierRate) return { x: r(), y: r() * (Hh / W) };   // a misread code
    return { x: (p.x + gauss(r) * nz * v.blur[i]) / W, y: (p.y + gauss(r) * nz * v.blur[i]) / W };
  });
}

// ---------------------------------------------------------------------------------------------
// scoring

/** Ground-truth unwrap: trunk = world y axis, front = toward view 0's camera, units = tree height. */
export function truthUnwrap(pts: P3[], c: CaptureSpec, tree: TreeSpec): Unwrapped[] {
  const cam = viewCamera(c, 0), H = tree.height ?? 2;
  const ys = pts.map((p) => p.y).sort((a, b) => a - b);
  const lo = ys[Math.floor(0.01 * (ys.length - 1))], hi = ys[Math.ceil(0.99 * (ys.length - 1))], sc = 1 / Math.max(1e-9, hi - lo);
  const fa = Math.atan2(cam.center.x, cam.center.z);
  void H;
  return pts.map((p) => {
    // rotate so the first camera sits at +z
    const ca = Math.cos(-fa), sa = Math.sin(-fa);
    const x = ca * p.x + sa * p.z, z = -sa * p.x + ca * p.z;
    return unwrapPoint({ x: x * sc, y: (p.y - lo) * sc, z: z * sc });
  });
}

export type TreeScore = {
  placed: number; tri: number; ray: number; interp: number;
  angMedDeg: number; ang95Deg: number;        // around-the-trunk error (best global offset)
  hMedPct: number; h95Pct: number;            // height error, % of tree height
  mirrored: boolean;                          // reconstruction came out as the mirror image
  cellWithin1: number;                        // share of LEDs within ±1 ledmap cell of where the true unwrap puts them
  ledmap: Ledmap;
};

export function scoreTree(rec: TreeRecon, truthU: Unwrapped[]): TreeScore {
  const n = truthU.length;
  const idx = [...Array(n).keys()].filter((i) => rec.unwrapped[i]);
  const evalFor = (mir: boolean) => {
    // best global angular offset: circular median of differences
    const diffs = idx.map((i) => { const a = mir ? 1 - rec.unwrapped[i]!.a : rec.unwrapped[i]!.a; let d = a - truthU[i].a; d -= Math.round(d); return d; });
    const off = circMedian(diffs);
    const ae = diffs.map((d) => { let e = d - off; e -= Math.round(e); return Math.abs(e) * 360; }).sort((a, b) => a - b);
    return { off, ae, med: ae[ae.length >> 1] ?? 0 };
  };
  const e0 = evalFor(false), e1 = evalFor(true), mirrored = e1.med < e0.med, e = mirrored ? e1 : e0;
  const he = idx.map((i) => Math.abs(rec.unwrapped[i]!.h - truthU[i].h) * 100).sort((a, b) => a - b);
  const pct = (v: number[], q: number) => v.length ? v[Math.min(v.length - 1, Math.floor(q * v.length))] : 0;
  // ledmap agreement: rasterise both at the same size; compare cell coords (wrapping in x)
  const lm = unwrapLedmap(rec.unwrapped);
  const recA = rec.unwrapped.map((u) => (u ? { ...u, a: (((mirrored ? 1 - u.a : u.a) - e.off) % 1 + 1) % 1 } : null));
  const L1 = unwrapLedmap(recA, { cols: lm.width, rows: lm.height }), L2 = unwrapLedmap(truthU, { cols: lm.width, rows: lm.height });
  const pos = (L: Ledmap) => { const m = new Map<number, [number, number]>(); L.map.forEach((v, c) => { if (v >= 0) m.set(v, [c % L.width, Math.floor(c / L.width)]); }); return m; };
  const p1 = pos(L1), p2 = pos(L2); let ok = 0;
  for (const i of idx) { const a = p1.get(i), b = p2.get(i); if (!a || !b) continue; let dx = Math.abs(a[0] - b[0]); dx = Math.min(dx, lm.width - dx); if (dx <= 1 && Math.abs(a[1] - b[1]) <= 1) ok++; }
  const cnt = (s: string) => rec.source.filter((x) => x === s).length;
  return { placed: idx.length, tri: cnt('tri'), ray: cnt('ray'), interp: cnt('interp'), angMedDeg: e.med, ang95Deg: pct(e.ae, 0.95), hMedPct: pct(he, 0.5), h95Pct: pct(he, 0.95), mirrored, cellWithin1: idx.length ? ok / n : 0, ledmap: lm };
}

function circMedian(d: number[]): number {
  if (!d.length) return 0;
  // mean direction, then a few median refinements around it
  let sx = 0, sy = 0; for (const x of d) { sx += Math.cos(2 * Math.PI * x); sy += Math.sin(2 * Math.PI * x); }
  let m = Math.atan2(sy, sx) / (2 * Math.PI);
  for (let it = 0; it < 3; it++) { const r = d.map((x) => { let e = x - m; e -= Math.round(e); return e; }).sort((a, b) => a - b); m += r[r.length >> 1]; }
  return m;
}
