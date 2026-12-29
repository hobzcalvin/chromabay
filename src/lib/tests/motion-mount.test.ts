import { test, expect, describe } from 'vitest';
import {
  axisMount, axisVector, boardAngle, front, frontIs, mirrorMount, mountFromWire, mountPatch, setBoardAngle,
  snapMount, steadyReading, turnMount, upIs, type Mount, type Vec3,
} from '$lib/motionMount';

const close = (a: Vec3, b: Vec3, d = 5) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i], d));
const same = (a: Mount, b: Mount) => { close(a.r, b.r); close(a.u, b.u); };
const rad = (d: number) => (d * Math.PI) / 180;
const PX = 0, PY = 2, PZ = 4;

/** What a sensor mounted as `m` reads while `v` (display frame: right, up, front) points up. */
const reads = (m: Mount, v: Vec3): Vec3 => {
  const f = front(m);
  return [0, 1, 2].map((i) => v[0] * m.r[i] + v[1] * m.u[i] + v[2] * f[i]) as Vec3;
};
/** A repeatable spread of arbitrary mounts. */
const mounts: Mount[] = Array.from({ length: 60 }, (_, i) => {
  const a = i * 2.399, z = 1 - (2 * i + 1) / 60, s = Math.sqrt(1 - z * z);
  const start = i % 2 ? axisMount(PX, PY) : axisMount(PZ, PX);
  return turnMount(upIs(start, [s * Math.cos(a), s * Math.sin(a), z]), i * 37);
});

describe('any-angle mount', () => {
  test('one reading is enough for a board parallel to the display, at any turn', () => {
    for (let d = -180; d < 180; d += 7) {
      const real = turnMount(axisMount(PX, PY), d);
      same(upIs(axisMount(PX, PY), reads(real, [0, 1, 0])), real);
    }
  });
  test('hanging, then lying face up (or just tipped back) finds any mount, whatever was set before', () => {
    for (const real of mounts) for (const before of [axisMount(PX, PY), axisMount(PZ, PX)]) {
      const hung = upIs(before, reads(real, [0, 1, 0]));
      close(hung.u, real.u);
      same(frontIs(hung, reads(real, [0, 0, 1]))!, real);
      same(frontIs(hung, reads(real, [0, Math.cos(rad(30)), Math.sin(rad(30))]))!, real);
    }
  });
  test('always a rotation, also when up lands where the front was', () => {
    for (const u of [axisVector(PZ), axisVector(5), [0.05, 0, 1] as Vec3]) {
      const m = upIs(axisMount(PX, PY), u);
      expect(Math.hypot(...m.r)).toBeCloseTo(1); expect(Math.hypot(...front(m))).toBeCloseTo(1);
    }
  });
  test('too little tip says nothing about the front', () => {
    expect(frontIs(axisMount(PX, PY), [0, 1, 0.1])).toBeNull();
  });
  test('the board angle reads clockwise from the top and can be typed', () => {
    const m = axisMount(PX, PY);
    expect(boardAngle(m)).toEqual({ axis: PY, deg: 0 });
    // The board's +Y points to the display's right: turned 90 degrees clockwise.
    expect(boardAngle({ r: axisVector(PY), u: axisVector(1) }).deg).toBeCloseTo(90);
    for (const x of mounts) expect(boardAngle(setBoardAngle(x, 33.5)).deg).toBeCloseTo(33.5);
  });
  test('Rotate and Mirror do what they do for whole axes', () => {
    same(turnMount(axisMount(PX, PY), 90), axisMount(3, PX));
    same(mirrorMount(axisMount(PX, PY)), axisMount(1, PY));
  });
  test('snaps to whole axes, never the same one twice', () => {
    expect(snapMount(turnMount(axisMount(PX, PY), 20))).toEqual({ ri: PX, up: PY });
    for (const m of mounts) { const s = snapMount(m); expect(s.ri >> 1).not.toBe(s.up >> 1); }
  });
  test('survives the wire', () => {
    const m = mounts[7], p = mountPatch(m);
    const back = mountFromWire([p.r0, p.r1, p.r2, p.u0, p.u1, p.u2]);
    close(back.r, m.r, 2); close(back.u, m.u, 2);
  });
  test('a reading taken while moving is refused', () => {
    close(steadyReading([[0, 1, 0.01], [0, 1, -0.01]])!, [0, 1, 0]);
    expect(steadyReading([[0, 1, 0], [0.5, 0.8, 0]])).toBeNull();
    expect(steadyReading([[0, 0, 0]])).toBeNull();
  });
});
