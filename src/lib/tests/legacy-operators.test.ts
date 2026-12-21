// Retired operator types (legacyOperators.ts): every name they map to must exist in the engine,
// the conversion must do what it says, and the FastLED hue → color port must match the engine.
// (That each migrated node renders like the operator it replaced was checked against the
// previous engine build when the operators were merged: byte-identical, over several
// parameter sets, sizes and frames.)
import { test, expect } from 'vitest';
import { LEGACY_OPERATORS, migrateLegacyNode, migrateLegacyPattern, fastledHueToHex } from '../legacyOperators';

const m: any = globalThis.__wasmModule;

function paramNames(op: string): string[] {
  const n = m.ccall('getOperatorParameterCount', 'number', ['string'], [op]);
  return Array.from({ length: n }, (_, i) =>
    JSON.parse(m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], [op, i])).name);
}

test('retired types are gone from the engine, and what they map to exists', () => {
  const n = m.ccall('getOperatorCount', 'number', [], []);
  const ops = Array.from({ length: n }, (_, i) => m.ccall('getOperatorName', 'string', ['number'], [i]));
  for (const [from, lo] of Object.entries(LEGACY_OPERATORS)) {
    expect(ops).not.toContain(from);
    expect(ops).toContain(lo.to);
    const names = paramNames(lo.to);
    const made = lo.convert ? Object.keys(lo.convert({ t: from, o: 0 }).p ?? {}) : [];
    for (const p of [...Object.keys(lo.fixed ?? {}), ...Object.values(lo.renames ?? {}), ...made]) expect(names, `${from} -> ${lo.to}.${p}`).toContain(p);
  }
});

test('a retired node becomes its replacement: type, renamed params, fixed values', () => {
  expect(migrateLegacyNode({ t: 'huerotate', o: 1, i: 0 })).toEqual(
    { t: 'coloradjust', o: 1, i: 0, p: { hue_speed: 30 } });
  // A stored value wins over the fixed one; x and m follow the rename too.
  expect(migrateLegacyNode({
    t: 'scroll', o: 2, i: 1, p: { speed: -50, vertical: true },
    x: { speed: 1 }, m: { speed: { s: 0, lo: -100, hi: 100, pr: 4 } },
  })).toEqual({
    t: 'tile', o: 2, i: 1, p: { tilesX: 1, tilesY: 1, scroll: -50, vertical: true },
    x: { scroll: 1 }, m: { scroll: { s: 0, lo: -100, hi: 100, pr: 4 } },
  });
  expect(migrateLegacyNode({ t: 'radial_rainbow', o: 0, p: { frequency: 3 } })).toEqual(
    { t: 'rainbow', o: 0, p: { style: 1, density: 3 } });
  // Rainbow's frequency is now density, in p, x and m; a node already using density keeps it.
  expect(migrateLegacyNode({ t: 'rainbow', o: 0, p: { style: 1, frequency: 2 }, x: { frequency: 0 }, m: { frequency: { s: 0, lo: 1, hi: 4, pr: 2 } } }))
    .toEqual({ t: 'rainbow', o: 0, p: { style: 1, density: 2 }, x: { density: 0 }, m: { density: { s: 0, lo: 1, hi: 4, pr: 2 } } });
  expect(migrateLegacyNode({ t: 'rainbow', o: 0, p: { frequency: 2, density: 5 } }))
    .toEqual({ t: 'rainbow', o: 0, p: { density: 5 } });
  expect(migrateLegacyPattern({ nodes: [{ t: 'rainbow', o: 0, p: { frequency: 2 } }], meta: { output: 0 } }).nodes[0])
    .toEqual({ t: 'rainbow', o: 0, p: { density: 2 } });
  // Current types pass through untouched, and so does a pattern with none retired.
  const n = { t: 'plasma', o: 0, p: { speed: 2 } };
  expect(migrateLegacyNode(n)).toBe(n);
  const sp = { nodes: [n], meta: { output: 0 } };
  expect(migrateLegacyPattern(sp)).toBe(sp);
  expect(migrateLegacyPattern({ nodes: [n, { t: 'invert', o: 1, i: 0 }], meta: { output: 1 } }).nodes[1])
    .toEqual({ t: 'coloradjust', o: 1, i: 0, p: { invert: 1 } });
});

test('Fade and Strobe become Solid Color: hue + saturation as a color, speeds as a rate', () => {
  expect(migrateLegacyNode({ t: 'strobe', o: 1, p: { rate: 5, duty_cycle: 0.3 } })).toEqual(
    { t: 'solid', o: 1, p: { color: '#ffffff', effect: 2, rate: 5, duty: 0.3 } });
  // Fade's input (it could dim one) is dropped; its radians/sec become cycles/sec.
  const f = migrateLegacyNode({ t: 'fade', o: 2, i: 0, p: { speed: Math.PI, hue: 0, saturation: 255 } });
  expect(f).toEqual({ t: 'solid', o: 2, p: { color: '#ff0000', effect: 1, rate: 0.5 } });
});

test("the hue → color port matches the engine's own FastLED conversion", () => {
  // A Gradient whose two ends are the same hue and saturation at full value is one CHSV color.
  const id = m.ccall('createOperatorInstance', 'number', ['string'], ['gradient']);
  const W = 2, H = 1, o = m._malloc(W * H * 3);
  const setF = (i: number, v: number) => m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [id, i, v]);
  try {
    for (const sat of [0, 1, 77, 128, 200, 254, 255]) for (let hue = 0; hue < 256; hue++) {
      setF(1, hue); setF(2, hue); setF(3, sat); setF(4, sat); setF(5, 255); setF(6, 255);
      m.ccall('renderOperator', null, Array(8).fill('number'), [id, 0, 0, o, W, H, 0, 16]);
      const px = m.HEAPU8.slice(o, o + 3);
      const hex = '#' + Array.from(px as Uint8Array).map((v) => v.toString(16).padStart(2, '0')).join('');
      expect(fastledHueToHex(hue, sat), `hue ${hue} sat ${sat}`).toBe(hex);
    }
  } finally {
    m._free(o);
    m.ccall('destroyOperatorInstance', null, ['number'], [id]);
  }
});

test('old Clock time zone settings become hours from local time', () => {
  const local = -new Date().getTimezoneOffset() / 60;
  const fixed = migrateLegacyNode({ t: 'clock', o: 0, p: { zone: 1, tz: local + 3, format: 1 } } as any);
  expect(fixed.p).toEqual({ format: 1, hours: 3 });
  const loc = migrateLegacyNode({ t: 'clock', o: 0, p: { tz: -8 } } as any);
  expect(loc.p).toEqual({});
  const now = { t: 'clock', o: 0, p: { hours: 2 } } as any;
  expect(migrateLegacyNode(now)).toBe(now);
});
