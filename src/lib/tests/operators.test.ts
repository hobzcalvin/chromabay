// Every operator in the WASM engine (the same C++ the firmware compiles), checked headlessly:
//  - it renders at its defaults on a matrix and on a 1-row strip without trapping;
//  - the editor's input count for it (operatorArity.ts, which decides the input handles and
//    which connections are allowed) matches the inputs the C++ actually reads, found by
//    rendering it twice with different pictures on each input. A node that showed an input it
//    ignores, or hid one it reads, fails here instead of confusing someone in the editor;
//  - generators produce something (not all black) and, unless static by design, animate.
import { test, expect, describe } from 'vitest';
import { operatorInputCount } from '../operatorArity';

const m: any = globalThis.__wasmModule;

function names(): string[] {
  const n = m.ccall('getOperatorCount', 'number', [], []);
  return Array.from({ length: n }, (_, i) => m.ccall('getOperatorName', 'string', ['number'], [i]));
}

type Pic = (x: number, y: number) => [number, number, number];
const picA: Pic = (x, y) => [(x * 37) & 255, (y * 53) & 255, 128];
const picB: Pic = (x, y) => [255 - ((x * 11) & 255), 40, (y * 29 + x * 5) & 255];
const gradA: Pic = (x, y) => [x * 9, y * 17, 200 - x * 4];
const gradB: Pic = (x) => [255 - x * 9, 128, x * 3];

/** Render `frames` frames (fresh instance) and return each frame's bytes. */
function render(op: string, W: number, H: number, in1: Pic | null, in2: Pic | null, times = [0, 16, 33, 50, 500, 1500]) {
  const id = m.ccall('createOperatorInstance', 'number', ['string'], [op]);
  expect(id).toBeGreaterThanOrEqual(0);
  const N = W * H * 3;
  const fill = (pic: Pic | null) => {
    if (!pic) return 0;
    const p = m._malloc(N);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const [r, g, b] = pic(x, y); const i = p + (y * W + x) * 3;
      m.HEAPU8[i] = r & 255; m.HEAPU8[i + 1] = g & 255; m.HEAPU8[i + 2] = b & 255;
    }
    return p;
  };
  const a = fill(in1), b = fill(in2), o = m._malloc(N);
  const out: Uint8Array[] = [];
  let prev = 0;
  for (const t of times) {
    m.HEAPU8.fill(0, o, o + N);
    m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'],
      [id, a, b, o, W, H, t, Math.max(1, t - prev)]);
    prev = t;
    out.push(m.HEAPU8.slice(o, o + N));
  }
  for (const p of [a, b, o]) if (p) m._free(p);
  m.ccall('destroyOperatorInstance', null, ['number'], [id]);
  return out;
}
const same = (x: Uint8Array[], y: Uint8Array[]) => x.every((f, k) => f.every((v, i) => v === y[k][i]));

// Operators whose output may legitimately ignore an input at their DEFAULT parameters, or
// that are random so two renders differ regardless: compare with the deterministic check off.
const RANDOM = new Set(['fire', 'raindrops', 'movingblob', 'static', 'glitch', 'particles']);
// Generators that hold still by default (no speed/animation at defaults).
const STATIC_BY_DEFAULT = new Set(['solid', 'shape', 'gradient', 'test', 'text', 'svgfill', 'symbol', 'venn', 'clock']);

describe('operators', () => {
  const ops = names();

  test('the engine lists the operators', () => {
    expect(ops.length).toBeGreaterThan(40);
    for (const o of ['osc', 'shape', 'solid', 'voronoi', 'quasicrystal', 'pinwheel', 'particles', 'kaleid',
      'pixelate', 'threshold', 'coloradjust', 'polar', 'rgbsplit', 'gradmap', 'displace']) expect(ops).toContain(o);
  });

  for (const op of ops) {
    test(`${op}: renders on a matrix and a strip; input count matches the editor`, () => {
      for (const [W, H] of [[24, 12], [60, 1], [1, 1]] as const) {
        render(op, W, H, picA, picB, [0, 16]);
      }
      if (RANDOM.has(op)) return;
      // The Code node with no program draws nothing and reads nothing; its inputs depend on the
      // program (src/lib/tests/script.test.ts covers in1/in2), and the editor always offers both.
      if (op === 'script') { expect(operatorInputCount(op)).toBe(2); return; }
      const W = 24, H = 12;
      const base = render(op, W, H, picA, picB);
      // Feed both a busy picture and a smooth gradient: some operators (e.g. Displace with a
      // map that happens to be symmetric) only show their dependence on one of them.
      const reads1 = !same(base, render(op, W, H, picB, picB)) || !same(render(op, W, H, gradA, gradB), render(op, W, H, gradB, gradB));
      const reads2 = !same(base, render(op, W, H, picA, picA)) || !same(render(op, W, H, gradA, gradB), render(op, W, H, gradA, gradA));
      const expected = reads2 ? 2 : reads1 ? 1 : 0;
      expect(operatorInputCount(op), `${op} reads input1=${reads1} input2=${reads2}`).toBe(expected);

      if (expected === 0) {
        const lit = base.some((f) => f.some((v) => v > 0));
        expect(lit, `${op} renders all black at its defaults`).toBe(true);
        if (!STATIC_BY_DEFAULT.has(op)) {
          const moves = base.some((f, k) => k > 0 && f.some((v, i) => v !== base[0][i]));
          expect(moves, `${op} doesn't animate at its defaults`).toBe(true);
        }
      }
    });
  }
});

// A two-input operator other than Blend: its second input must survive save/load (the
// serializer used to special-case `blend` by name and dropped `i2` for anything else).
import { serializePattern, deserializePattern } from '../patternSerializer';
test('displace keeps both inputs through a save/load round trip', () => {
  const src = { nodes: [{ t: 'plasma', o: 0 }, { t: 'osc', o: 1 }, { t: 'displace', o: 0, i: 0, i2: 1 }], meta: { output: 0 } } as any;
  const g = deserializePattern(src);
  const handles = g.edges.filter((e: any) => g.nodes.find((n: any) => n.id === e.target)?.data.type === 'displace')
    .map((e: any) => e.targetHandle).sort();
  expect(handles).toEqual(['input-1', 'input-2']);
  const again = serializePattern(g.nodes, g.edges, g.nodeParameters);
  const d = again.nodes.find((n: any) => n.t === 'displace')!;
  expect(d.i).toBeDefined();
  expect(d.i2).toBeDefined();
  expect(d.i).not.toBe(d.i2);
});

test('serializing ignores an edge whose source node is gone (mid-load state)', () => {
  const src = { nodes: [{ t: 'plasma', o: 0 }, { t: 'blur', o: 0, i: 0 }], meta: { output: 0 } } as any;
  const g = deserializePattern(src);
  const stale = { id: 'stale', source: 'gone', target: g.nodes[1].id, sourceHandle: 'output', targetHandle: 'input' };
  const out = serializePattern(g.nodes, [...g.edges, stale] as any, g.nodeParameters);
  expect(out.nodes.map((n: any) => n.t)).toEqual(['plasma', 'blur']);
});

test('Clock in local mode follows the time zone the app reports (DST changes included)', () => {
  const frame = (tzMin: number) => {
    m.ccall('setWallClock', null, ['number'], [1793570400]); // 2026-11-02 00:40 UTC
    m.ccall('setWallClockTz', null, ['number'], [tzMin]);
    return render('clock', 32, 8, null, null, [0])[0];
  };
  const pdt = frame(-420), pst = frame(-480);
  expect(same([pdt], [pst])).toBe(false);          // 17:40 vs 16:40
  expect(same([frame(-420)], [pdt])).toBe(true);
});

// Which columns / rows of a frame have any lit pixel.
function litSpan(f: Uint8Array, W: number, H: number) {
  let x0 = W, x1 = -1, y0 = H, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 3;
    if (f[i] || f[i + 1] || f[i + 2]) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  return { x0, x1, y0, y1 };
}

test('Clock fits a 16x16 panel: hours over minutes, nothing cut off', () => {
  m.ccall('setWallClock', null, ['number'], [1793570400]);
  m.ccall('setWallClockTz', null, ['number'], [0]); // 00:40
  const f = render('clock', 16, 16, null, null, [0])[0];
  const s = litSpan(f, 16, 16);
  expect(s.x0).toBeGreaterThan(0);   // centered, not starting at the left edge (cut off)
  expect(s.x1).toBeLessThan(15);
  expect(s.y0).toBeLessThan(8);      // one row of digits in each half
  expect(s.y1).toBeGreaterThanOrEqual(8);
  // A wide panel keeps one line, in a bigger font than 5x8.
  const g = litSpan(render('clock', 64, 16, null, null, [0])[0], 64, 16);
  expect(g.y1 - g.y0).toBeGreaterThan(8);
});

test('Clock "hours from local time" shifts the time by whole hours', () => {
  m.ccall('setWallClock', null, ['number'], [1793570400]);
  const at = (tzMin: number, hours: number) => {
    m.ccall('setWallClockTz', null, ['number'], [tzMin]);
    const id = m.ccall('createOperatorInstance', 'number', ['string'], ['clock']);
    const N = 32 * 8 * 3, o = m._malloc(N);
    for (let i = 0; i < 8; i++) {
      const info = JSON.parse(m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], ['clock', i]));
      if (info.type === 3) m.ccall('setOperatorColorParameter', null, ['number', 'number', 'number', 'number', 'number'], [id, i, 255, 255, 255]);
      else m.ccall('setOperatorIntParameter', null, ['number', 'number', 'number'], [id, i, info.name === 'hours' ? hours : (info.default | 0)]);
    }
    m.HEAPU8.fill(0, o, o + N);
    m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'], [id, 0, 0, o, 32, 8, 0, 16]);
    const out = m.HEAPU8.slice(o, o + N);
    m._free(o); m.ccall('destroyOperatorInstance', null, ['number'], [id]);
    return out;
  };
  expect(same([at(-480, 3)], [at(-300, 0)])).toBe(true);   // PST + 3 h = EST
  expect(same([at(-480, 3)], [at(-480, 0)])).toBe(false);
});

test('Blend Key mode: input 2 overwrites input 1 wherever input 2 is lit, input 1 shows through black', () => {
  const info = (i: number) => m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], ['blend', i]);
  expect(info(1)).toContain('Key');
  const KEY = 8;
  const W = 4, H = 1, N = W * H * 3;
  const id = m.ccall('createOperatorInstance', 'number', ['string'], ['blend']);
  m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [id, 0, 1]);
  m.ccall('setOperatorIntParameter', null, ['number', 'number', 'number'], [id, 1, KEY]);
  const buf = (px: number[][]) => { const p = m._malloc(N); m.HEAPU8.set(px.flat(), p); return p; };
  const a = buf([[10, 200, 30], [10, 200, 30], [10, 200, 30], [10, 200, 30]]);
  //        black      saturated blue  dim (half coverage)  bright
  const b = buf([[0, 0, 0], [0, 0, 255], [32, 0, 0], [255, 255, 255]]);
  const o = m._malloc(N);
  m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'],
    [id, a, b, o, W, H, 0, 16]);
  const out = Array.from(m.HEAPU8.slice(o, o + N) as Uint8Array);
  for (const p of [a, b, o]) m._free(p);
  m.ccall('destroyOperatorInstance', null, ['number'], [id]);
  expect(out.slice(0, 3)).toEqual([10, 200, 30]);   // black on top: input 1 untouched
  expect(out.slice(3, 6)).toEqual([0, 0, 255]);     // any lit colour fully replaces
  expect(out.slice(6, 9)).toEqual([21, 100, 15]);   // near-black fringe fades (50% at 32)
  expect(out.slice(9, 12)).toEqual([255, 255, 255]);
});

test('Feedback Smooth mode eases toward the input both ways and actually arrives', () => {
  const info = m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], ['feedback', 5]);
  expect(info).toContain('Smooth');
  const W = 2, H = 1, N = W * H * 3;
  const id = m.ccall('createOperatorInstance', 'number', ['string'], ['feedback']);
  const setF = (i: number, v: number) => m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [id, i, v]);
  setF(0, 0.4); setF(1, 1); setF(2, 0); setF(3, 0); setF(4, 0); // 40% left after 1 s, no motion
  m.ccall('setOperatorIntParameter', null, ['number', 'number', 'number'], [id, 5, 3]);
  const inp = m._malloc(N), o = m._malloc(N);
  let t = 0;
  const run = (v: number, frames: number) => {
    m.HEAPU8.fill(v, inp, inp + N);
    for (let k = 0; k < frames; k++) {
      t += 16;
      m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'],
        [id, inp, 0, o, W, H, t, 16]);
    }
    return m.HEAPU8[o];
  };
  expect(run(0, 1)).toBe(0);                // first frame is the input
  const first = run(255, 1);
  expect(first).toBeGreaterThan(0);          // starts moving at once...
  expect(first).toBeLessThan(10);            // ...but doesn't jump
  const oneSec = run(255, 62);               // ~1 s in: 60% of the way (255 * 0.6 = 153)
  expect(oneSec).toBeGreaterThan(145);
  expect(oneSec).toBeLessThan(160);
  expect(run(255, 60 * 15)).toBe(255);       // the slow tail doesn't stall short of the target
  const down = run(0, 62);                   // and it eases down too
  expect(down).toBeGreaterThan(95);
  expect(down).toBeLessThan(110);
  expect(run(0, 60 * 15)).toBe(0);
  m._free(inp); m._free(o);
  m.ccall('destroyOperatorInstance', null, ['number'], [id]);
});
