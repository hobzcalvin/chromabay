// Retired operator types (legacyOperators.ts / native/LegacyOperators.h): the app's table and
// the firmware's must say the same thing, and every name they map to must exist in the engine.
// (That each migrated node renders byte-for-byte like the operator it replaced was checked
// against the previous engine build when the operators were merged.)
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { LEGACY_OPERATORS, migrateLegacyNode, migrateLegacyPattern } from '../legacyOperators';

const m: any = globalThis.__wasmModule;

/** The C++ table, parsed back into the TS shape. */
function cppTable() {
  const src = readFileSync(path.resolve(process.cwd(), 'native/LegacyOperators.h'), 'utf8');
  const arrays = new Map<string, string>();
  for (const a of src.matchAll(/static const Legacy\w+ (k\w+)\[\] = \{(.*?)\};/gs)) arrays.set(a[1], a[2]);
  const pairs = (name: string) =>
    [...(arrays.get(name) ?? '').matchAll(/\{\s*"(\w+)",\s*("?)([\w.-]+)\2\s*\}/g)].map((x) => [x[1], x[3]] as const);
  const table: Record<string, any> = {};
  const body = src.match(/kTable\[\] = \{(.*?)\n\};/s)![1];
  for (const row of body.matchAll(/\{\s*"(\w+)",\s*"(\w+)",\s*(k\w+),\s*(k\w+)\s*\}/g)) {
    const renames = Object.fromEntries(pairs(row[3]));
    table[row[1]] = {
      to: row[2],
      ...(Object.keys(renames).length ? { renames } : {}),
      fixed: Object.fromEntries(pairs(row[4]).map(([k, v]) => [k, Number(v)])),
    };
  }
  return table;
}

function paramNames(op: string): string[] {
  const n = m.ccall('getOperatorParameterCount', 'number', ['string'], [op]);
  return Array.from({ length: n }, (_, i) =>
    JSON.parse(m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], [op, i])).name);
}

test('the app and the firmware retire the same types the same way', () => {
  expect(cppTable()).toEqual(LEGACY_OPERATORS);
});

test('retired types are gone from the engine, and what they map to exists', () => {
  const n = m.ccall('getOperatorCount', 'number', [], []);
  const ops = Array.from({ length: n }, (_, i) => m.ccall('getOperatorName', 'string', ['number'], [i]));
  for (const [from, lo] of Object.entries(LEGACY_OPERATORS)) {
    expect(ops).not.toContain(from);
    expect(ops).toContain(lo.to);
    const names = paramNames(lo.to);
    for (const p of [...Object.keys(lo.fixed), ...Object.values(lo.renames ?? {})]) expect(names, `${from} -> ${lo.to}.${p}`).toContain(p);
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
    { t: 'rainbow', o: 0, p: { style: 1, frequency: 3 } });
  // Current types pass through untouched, and so does a pattern with none retired.
  const n = { t: 'plasma', o: 0, p: { speed: 2 } };
  expect(migrateLegacyNode(n)).toBe(n);
  const sp = { nodes: [n], meta: { output: 0 } };
  expect(migrateLegacyPattern(sp)).toBe(sp);
  expect(migrateLegacyPattern({ nodes: [n, { t: 'invert', o: 1, i: 0 }], meta: { output: 1 } }).nodes[1])
    .toEqual({ t: 'coloradjust', o: 1, i: 0, p: { invert: 1 } });
});
