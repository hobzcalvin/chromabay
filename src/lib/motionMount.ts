// How a motion sensor sits in the display, at any angle: the display's right and up as unit
// vectors in the sensor's own frame (Motion::Mount in native/MotionInput.h). Toward the viewer is
// right × up, so a mirror image can't be described.
export type Vec3 = [number, number, number];
export interface Mount { r: Vec3; u: Vec3 }

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 =>
  [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const mix = (a: Vec3, ka: number, b: Vec3, kb: number): Vec3 =>
  [a[0] * ka + b[0] * kb, a[1] * ka + b[1] * kb, a[2] * ka + b[2] * kb];
const len = (a: Vec3) => Math.sqrt(dot(a, a));
const unit = (a: Vec3): Vec3 => { const n = len(a); return [a[0] / n, a[1] / n, a[2] / n]; };
/** The part of `a` at a right angle to the unit vector `n`. */
const across = (a: Vec3, n: Vec3) => mix(a, 1, n, -dot(a, n));

/** Axis codes as in MOTION_AXES: 0 +X, 1 −X, 2 +Y, 3 −Y, 4 +Z, 5 −Z. */
export function axisVector(code: number): Vec3 {
  const v: Vec3 = [0, 0, 0];
  v[code >> 1] = code & 1 ? -1 : 1;
  return v;
}
export function nearestAxis(v: Vec3, not = -1): number {
  let k = -1;
  for (let i = 0; i < 3; i++) if (i !== not && (k < 0 || Math.abs(v[i]) > Math.abs(v[k]))) k = i;
  return 2 * k + (v[k] < 0 ? 1 : 0);
}
export const axisMount = (ri: number, up: number): Mount => ({ r: axisVector(ri), u: axisVector(up) });
/** The closest mount made of whole axes. */
export function snapMount(m: Mount): { ri: number; up: number } {
  const up = nearestAxis(m.u);
  return { up, ri: nearestAxis(m.r, up >> 1) };
}

/** The sensor direction that points out of the display, toward the viewer. */
export const front = (m: Mount) => cross(m.r, m.u);

/**
 * The display hangs the way it's used: what the accelerometer reads (+1 g along "up" at rest) is
 * up, exactly. One reading can't say which way the display faces, so that stays as it was, as
 * nearly as possible: right for a board parallel to the display, turned by any angle.
 */
export function upIs(m: Mount, reading: Vec3): Mount {
  const u = unit(reading);
  let z = across(front(m), u);
  // Up is now where the front was, which says nothing about the front: take any whole axis.
  if (len(z) < 0.2) z = across(axisVector(2 * [0, 1, 2].sort((a, b) => Math.abs(u[a]) - Math.abs(u[b]))[0]), u);
  z = unit(z);
  return { r: cross(u, z), u };
}

/**
 * The display is tipped back from hanging (best: lying face up): the reading has moved toward the
 * front, so the front is the part of it that isn't up. With upIs() that settles all three angles.
 * Null when it's tipped too little to tell (under ~20 degrees, or nearly upside down).
 */
export function frontIs(m: Mount, reading: Vec3): Mount | null {
  const z = across(unit(reading), m.u);
  if (len(z) < 0.34) return null;
  return { r: cross(m.u, unit(z)), u: m.u };
}

/** Turn the picture clockwise on the display, as the viewer sees it. */
export function turnMount(m: Mount, deg: number): Mount {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return { u: mix(m.u, c, m.r, s), r: mix(m.r, c, m.u, -s) };
}
/** The sensor seen from behind: left and right swap. */
export const mirrorMount = (m: Mount): Mount => ({ r: mix(m.r, -1, m.r, 0), u: m.u });

/**
 * How the board is turned, as the viewer sees it: which way one of its arrows (+Y, or +X when +Y
 * points at or away from the viewer) points, in degrees clockwise from the display's top.
 */
export function boardAngle(m: Mount): { axis: number; deg: number } {
  const k = Math.abs(front(m)[1]) > 0.8 ? 0 : 1;
  return { axis: 2 * k, deg: (Math.atan2(m.r[k], m.u[k]) * 180) / Math.PI };
}
export const setBoardAngle = (m: Mount, deg: number) => turnMount(m, boardAngle(m).deg - deg);

/** Average of readings taken while the display is held still; null if it moved. */
export function steadyReading(s: Vec3[]): Vec3 | null {
  if (!s.length) return null;
  const mean = [0, 1, 2].map((i) => s.reduce((t, v) => t + v[i], 0) / s.length) as Vec3;
  if (Math.abs(len(mean) - 1) > 0.4) return null;
  return s.every((v) => len(mix(v, 1, mean, -1)) < 0.08) ? mean : null;
}

// On the wire: thousandths.
export const mountFromWire = (mv: number[]): Mount =>
  ({ r: mv.slice(0, 3).map((v) => v / 1000) as Vec3, u: mv.slice(3, 6).map((v) => v / 1000) as Vec3 });
export function mountPatch(m: Mount) {
  const k = (v: number) => Math.round(v * 1000) || 0;
  return { free: 1, r0: k(m.r[0]), r1: k(m.r[1]), r2: k(m.r[2]), u0: k(m.u[0]), u1: k(m.u[1]), u2: k(m.u[2]) };
}
