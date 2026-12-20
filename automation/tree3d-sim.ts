#!/usr/bin/env node
// 3D auto-layout bench: a virtual Christmas tree scanned from several angles → reconstructTree →
// unwrapped ledmap, scored against the tree's true geometry.
//
//   node --import ./automation/ts-resolve.mjs automation/tree3d-sim.ts [nameFilter...] [--full] [--seed=N] [--json]
//
// Default (fast) mode feeds each view's ideal decoded points (+ centroid noise, + occasional misread
// codes) straight to the reconstruction. --full renders every scan with the synthetic camera
// (autoLayoutSim.ts) and runs the real closed-loop scan + decoder on it, exactly as the app does.
import { reconstructTree, type TreeView } from '../src/lib/tree3d.ts';
import { generateTree, projectView, fastObservations, truthUnwrap, scoreTree, type TreeSpec, type CaptureSpec } from '../src/lib/tree3dSim.ts';
import { simulateCapture, type SimScenario } from '../src/lib/autoLayoutSim.ts';
import { runAutoScan } from '../src/lib/autoScan.ts';
import { bitsFor } from '../src/lib/structuredLight.ts';

type Case = { name: string; tree: TreeSpec; cap: CaptureSpec; outliers?: number; scene?: Partial<SimScenario> };
export const TREE_CASES: Case[] = [
  { name: 'spiral-200-turntable-8', tree: { leds: 200, style: 'spiral' }, cap: { views: 8, mode: 'turntable' } },
  { name: 'draped-300-turntable-8', tree: { leds: 300, style: 'draped' }, cap: { views: 8, mode: 'turntable' } },
  { name: 'draped-300-turntable-6', tree: { leds: 300, style: 'draped', seed: 2 }, cap: { views: 6, mode: 'turntable' } },
  { name: 'draped-300-turntable-4', tree: { leds: 300, style: 'draped', seed: 3 }, cap: { views: 4, mode: 'turntable' } },
  { name: 'draped-300-walk-8', tree: { leds: 300, style: 'draped', seed: 4 }, cap: { views: 8, mode: 'walk' } },
  { name: 'draped-300-walk-6-sloppy', tree: { leds: 300, style: 'draped', seed: 5 }, cap: { views: 6, mode: 'walk', stepJitterDeg: 15, handheld: 1.5 } },
  { name: 'draped-500-walk-10', tree: { leds: 500, style: 'draped', seed: 6 }, cap: { views: 10, mode: 'walk' } },
  { name: 'vertical-240-turntable-8', tree: { leds: 240, style: 'vertical' }, cap: { views: 8, mode: 'turntable' } },
  { name: 'random-300-walk-8', tree: { leds: 300, style: 'random', seed: 7 }, cap: { views: 8, mode: 'walk' } },
  { name: 'spiral-200-left-turns', tree: { leds: 200, style: 'spiral', seed: 8 }, cap: { views: 8, mode: 'turntable', direction: -1 } },
  { name: 'draped-300-zoomed-close', tree: { leds: 300, style: 'draped', seed: 9 }, cap: { views: 8, mode: 'walk', dist: 2.2, focal: 0.6, camH: 1.0 } },
  { name: 'draped-300-far-tele', tree: { leds: 300, style: 'draped', seed: 10 }, cap: { views: 8, mode: 'turntable', dist: 5, focal: 1.3 } },
  { name: 'draped-300-dense-foliage', tree: { leds: 300, style: 'draped', seed: 11, depth: [0.4, 0.95] }, cap: { views: 8, mode: 'turntable', foliage: 0.07 } },
  { name: 'draped-300-misreads', tree: { leds: 300, style: 'draped', seed: 12 }, cap: { views: 8, mode: 'walk' }, outliers: 0.01 },
  { name: 'draped-300-half-circle-5', tree: { leds: 300, style: 'draped', seed: 13 }, cap: { views: 5, mode: 'walk', stepDeg: 45 } },
];

const args = process.argv.slice(2);
const full = args.includes('--full'), json = args.includes('--json');
const seedArg = +(args.find((a) => a.startsWith('--seed='))?.slice(7) ?? 0);
const filt = args.filter((a) => !a.startsWith('--'));
const list = TREE_CASES.filter((c) => !filt.length || filt.some((f) => c.name.includes(f)))
  .map((c) => (seedArg ? { ...c, tree: { ...c.tree, seed: (c.tree.seed ?? 1) + 100 * seedArg }, cap: { ...c.cap, seed: (c.cap.seed ?? 1) + 100 * seedArg } } : c));

async function fullScan(c: Case, k: number, v: ReturnType<typeof projectView>): Promise<(TreeView['points'])> {
  const W = c.cap.imgW ?? 512, H = c.cap.imgH ?? 288, n = c.tree.leds, bits = bitsFor(n);
  const base: SimScenario = { name: c.name, layout: { kind: 'projected', img: v.img, gain: v.gain, blur: v.blur }, imgW: W, imgH: H, seed: 1000 * k + 17 + seedArg * 7, installSeed: 1 + seedArg,
    ledVar: 0.2, ambient: 0.03, ...(c.scene ?? {}) };
  let kind: any = 'strobe', bri = 40, mask: number[] | undefined, anc: any, seed = 1;
  const io = {
    flash: async (kk: any, b: number, only?: number[], an?: any) => { kind = kk; bri = b; mask = only; anc = an; },
    capture: async (ms: number) => simulateCapture({ ...base, seq: kind, ledLevel: 0.6 * bri / 40, pwmDuty: bri / 255, durationMs: ms, seed: base.seed! + seed++, onlyLeds: mask, anchorLeds: anc?.leds, anchorScale: anc ? anc.brightness / bri : 1 }).frames,
  };
  const r = await runAutoScan(io, { numLeds: n, bits, kind: 'comp', frameMs: 220 });
  return r.points.map((p) => (p ? { x: p.x, y: p.y } : null));
}

const rows: any[] = [];
for (const c of list) {
  const t0 = Date.now();
  const pts = generateTree(c.tree);
  const views: TreeView[] = [];
  let seen = 0;
  for (let k = 0; k < c.cap.views; k++) {
    const v = projectView(c.tree, pts, c.cap, k);
    const obs = full ? await fullScan(c, k, v) : fastObservations(v, c.cap, { seed: k + 1 + 31 * seedArg, outlierRate: c.outliers });
    seen += obs.filter(Boolean).length;
    views.push({ points: obs, aspect: (c.cap.imgH ?? 288) / (c.cap.imgW ?? 512) });
  }
  const t1 = Date.now();
  const rec = reconstructTree(views, c.tree.leds, { direction: c.cap.direction ?? 1 });
  const t2 = Date.now();
  const s = scoreTree(rec, truthUnwrap(pts, c.cap, c.tree));
  const row = { name: c.name, n: c.tree.leds, views: c.cap.views, perView: Math.round(seen / c.cap.views), ok: rec.ok, reason: rec.reason, ...s, ledmap: `${s.ledmap.width}x${s.ledmap.height}`,
    rmsPx: +rec.rmsPx.toFixed(2), focal: +rec.focal.toFixed(2), mirror: rec.mirrorDecided, mratio: +rec.mirrorRatio.toFixed(2), scanS: (t1 - t0) / 1000, reconS: (t2 - t1) / 1000 };
  rows.push(row);
  if (!json) console.log(`${c.name.padEnd(28)} seen/view ${String(row.perView).padStart(3)}/${c.tree.leds}  placed ${s.placed} (tri ${s.tri} ray ${s.ray} int ${s.interp})  ang ${s.angMedDeg.toFixed(1)}°/${s.ang95Deg.toFixed(1)}°  h ${s.hMedPct.toFixed(1)}%/${s.h95Pct.toFixed(1)}%  ±1cell ${(100 * s.cellWithin1).toFixed(0)}%  ${row.ledmap}  ${s.mirrored ? 'MIRRORED' : 'ok'}(${row.mirror} ${row.mratio})  f ${row.focal} rms ${row.rmsPx}  ${row.reconS.toFixed(1)}s${full ? ` scan ${row.scanS.toFixed(0)}s` : ''}`);
}
if (json) console.log(JSON.stringify(rows, null, 1));
else {
  const m = (k: string) => rows.reduce((a, r) => a + r[k], 0) / rows.length;
  console.log(`\nmean: ±1 cell ${(100 * m('cellWithin1')).toFixed(1)}%, angle median ${m('angMedDeg').toFixed(2)}°, height median ${m('hMedPct').toFixed(2)}%, mirrored ${rows.filter((r) => r.mirrored).length}/${rows.length}`);
}
