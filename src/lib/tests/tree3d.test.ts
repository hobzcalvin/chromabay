import { describe, it, expect } from 'vitest';
import { reconstructTree, unwrapLedmap, type Unwrapped } from '../tree3d';
import { generateTree, projectView, fastObservations, truthUnwrap, scoreTree, type TreeSpec, type CaptureSpec } from '../tree3dSim';

function scan(tree: TreeSpec, cap: CaptureSpec, outlierRate = 0) {
  const pts = generateTree(tree);
  const views = Array.from({ length: cap.views }, (_, k) => ({
    points: fastObservations(projectView(tree, pts, cap, k), cap, { seed: k + 1, outlierRate }),
    aspect: (cap.imgH ?? 288) / (cap.imgW ?? 512),
  }));
  return { pts, views };
}

describe('3D tree reconstruction', () => {
  it('rebuilds a draped tree from 6 turntable scans and unwraps it round the trunk', () => {
    const tree: TreeSpec = { leds: 150, style: 'draped', seed: 3 }, cap: CaptureSpec = { views: 6, mode: 'turntable' };
    const { pts, views } = scan(tree, cap);
    // each scan sees roughly half the tree (the far side is behind the foliage)
    for (const v of views) expect(v.points.filter(Boolean).length).toBeLessThan(0.75 * 150);
    const rec = reconstructTree(views, 150, { direction: 1 });
    expect(rec.ok).toBe(true);
    const s = scoreTree(rec, truthUnwrap(pts, cap, tree));
    expect(s.mirrored).toBe(false);
    expect(s.placed).toBeGreaterThanOrEqual(145);
    expect(s.angMedDeg).toBeLessThan(4);
    expect(s.hMedPct).toBeLessThan(2);
    expect(s.cellWithin1).toBeGreaterThan(0.9);
    expect(Math.abs(rec.focal - 0.8)).toBeLessThan(0.1);
  }, 30000);

  it('handles a handheld walk-around with misread codes and an unknown zoom', () => {
    const tree: TreeSpec = { leds: 200, style: 'spiral', seed: 5 }, cap: CaptureSpec = { views: 8, mode: 'walk', focal: 1.1, dist: 4 };
    const { pts, views } = scan(tree, cap, 0.01);
    const rec = reconstructTree(views, 200, { direction: 1, focal: 0.8 });
    const s = scoreTree(rec, truthUnwrap(pts, cap, tree));
    expect(s.mirrored).toBe(false);
    expect(s.cellWithin1).toBeGreaterThan(0.88);
    expect(Math.abs(rec.focal - 1.1)).toBeLessThan(0.15);
  }, 30000);

  it('places every LED even when most are hidden, filling in along the string', () => {
    const tree: TreeSpec = { leds: 200, style: 'draped', seed: 11, depth: [0.4, 0.95] }, cap: CaptureSpec = { views: 6, mode: 'turntable', foliage: 0.07 };
    const { pts, views } = scan(tree, cap);
    const rec = reconstructTree(views, 200, { direction: 1 });
    expect(rec.source.filter((x) => x === 'interp').length).toBeGreaterThan(20);   // many never seen…
    expect(rec.pts3.every(Boolean)).toBe(true);                                      // …all placed
    const s = scoreTree(rec, truthUnwrap(pts, cap, tree));
    expect(s.cellWithin1).toBeGreaterThan(0.8);
    const l = unwrapLedmap(rec.unwrapped);
    expect(new Set(l.map.filter((v) => v >= 0)).size).toBe(200);
  }, 30000);

  it('refuses too few scans', () => {
    const { views } = scan({ leds: 60, style: 'spiral' }, { views: 2, mode: 'turntable' });
    expect(reconstructTree(views, 60).ok).toBe(false);
  });
});

describe('unwrapLedmap', () => {
  it('places every LED exactly once, wrapping round the seam', () => {
    // 40 LEDs crowded into a narrow band across the seam: collisions must wrap, not drop
    const u: Unwrapped[] = Array.from({ length: 40 }, (_, i) => ({ a: (0.98 + (i % 5) * 0.01) % 1, h: Math.floor(i / 5) / 7, r: 0.3 }));
    const l = unwrapLedmap(u, { cols: 12, rows: 8 });
    const seen = l.map.filter((v) => v >= 0);
    expect(seen.length).toBe(40);
    expect(new Set(seen).size).toBe(40);
    // nothing landed in the middle of the map: the band stays near columns 0 / 11
    for (let c = 0; c < l.map.length; c++) if (l.map[c] >= 0) { const x = c % 12; expect(x <= 3 || x >= 8).toBe(true); }
  });

  it('puts the treetop on the top row and the first scan’s front in the middle', () => {
    const u: Unwrapped[] = [{ a: 0.5, h: 0, r: 0.05 }, { a: 0.5, h: 1, r: 0.4 }, { a: 0.0, h: 1, r: 0.4 }, { a: 0.25, h: 0.5, r: 0.3 }];
    const l = unwrapLedmap(u, { cols: 8, rows: 5 });
    const at = (i: number) => { const c = l.map.indexOf(i); return { x: c % l.width, y: Math.floor(c / l.width) }; };
    expect(at(0)).toEqual({ x: 4, y: 0 });
    expect(at(1).y).toBe(4);
    expect(at(2).x).toBe(0);
    // mirror flips around the trunk
    const m = unwrapLedmap(u, { cols: 8, rows: 5, mirror: true });
    expect(m.map.indexOf(3) % 8).toBe(6);
  });
});
