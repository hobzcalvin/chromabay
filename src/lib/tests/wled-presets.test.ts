// WLED's presets.json → patterns. The generated programs run in the WASM engine: the same C++
// the board runs.
import { test, expect } from 'vitest';
import { wledPresetsToChromaBay, wledPresetWarnings, wledCustomPalette, isWledPresets } from '../wledPresets';
import { WLED_EFFECTS, WLED_PALETTES } from '../wledTables';
import { render, at, seg, one, node } from './harness/wledPresets';

test('the tables follow WLED\'s numbering', () => {
  expect([WLED_EFFECTS[0], WLED_EFFECTS[9], WLED_EFFECTS[66], WLED_EFFECTS[110]]).toEqual(['Solid', 'Rainbow', 'Fire 2012', 'Flow']);
  expect(WLED_PALETTES).toHaveLength(67);
  expect(WLED_PALETTES.every((p) => p.split(' ').length === 16)).toBe(true);
});

test('a solid color is exactly that color, adjustable on the Interact page', () => {
  const r = one();
  expect(r.patterns[0]).toMatchObject({ id: 1, match: 'same', effects: ['Solid'] });
  expect(r.patterns[0].pattern.meta.name).toBe('A');
  expect(r.patterns[0].pattern.nodes[0]).toMatchObject({ t: 'script', x: { c1: 0 } });
  const { frames } = render(node(r), 10, 1, [0]);
  expect(at(frames[0], 0)).toEqual([255, 0, 0]);
  expect(at(frames[0], 9)).toEqual([255, 0, 0]);
});

test('segments keep their place, order, reverse, grouping and spacing', () => {
  const r = wledPresetsToChromaBay({ 1: { n: 'B', on: true, seg: [
    seg({ start: 0, stop: 10 }), seg({ start: 10, stop: 20, col: [[0, 255, 0]], grp: 1, spc: 1 }), seg({ start: 20, stop: 25, on: false }), { stop: 0 },
    seg({ start: 25, stop: 30, fx: 98, ix: 40, rev: true }),
  ] } }, { total: 30 });
  const [fr] = render(node(r), 30, 1, [0]).frames;
  expect(at(fr, 9)).toEqual([255, 0, 0]);
  expect([10, 11, 12, 13].map((k) => at(fr, k)[1])).toEqual([255, 0, 255, 0]);
  expect(at(fr, 22)).toEqual([0, 0, 0]);
  // Percent 40% of 5 LEDs, from the far end.
  expect([25, 26, 27, 28, 29].map((k) => at(fr, k)[0])).toEqual([0, 0, 0, 255, 255]);
  // The same preset on a strip twice as long: segments scale.
  expect(at(render(node(r), 60, 1, [0]).frames[0], 19)).toEqual([255, 0, 0]);
});

test('2D segments and their direction', () => {
  const r = wledPresetsToChromaBay({ 1: { n: 'C', seg: [seg({ start: 0, stop: 8, startY: 4, stopY: 8, fx: 98, ix: 50, m12: 1 })] } }, { width: 8, height: 8 });
  const [fr] = render(node(r), 8, 8, [0]).frames;
  expect([0, 3, 4, 5, 6, 7].map((y) => at(fr, y * 8 + 2))).toEqual([[0, 0, 0], [0, 0, 0], [0, 0, 255], [0, 0, 255], [255, 0, 0], [255, 0, 0]]);
});

test('brightness is relative to the brightest preset', () => {
  const r = wledPresetsToChromaBay({ 1: { n: 'a', bri: 200, seg: seg() }, 2: { n: 'b', bri: 100, seg: seg() } });
  expect(r.brightness).toBe(200);
  expect(at(render(node(r, 0), 4, 1, [0]).frames[0], 0)[0]).toBe(255);
  expect(at(render(node(r, 1), 4, 1, [0]).frames[0], 0)[0]).toBeCloseTo(128, -1);
});

test('palettes: fixed, from the colors, and custom ones', () => {
  const pal = (n: number, palettes?: any[]) => render(node(one({ fx: 65, pal: n, sx: 0, ix: 128 }, { palettes })), 32, 1, [0]).frames[0];
  const bandsOf = pal(12); // Rainbow Bands: every other color black
  expect(at(bandsOf, 0)[0]).toBeGreaterThan(180); // a quarter of the way to black
  expect(Math.max(...at(bandsOf, 2))).toBeLessThan(90);
  expect(at(pal(2), 5)).toEqual([255, 0, 0]);
  const custom = [{ palette: [0, '00ff00', 255, '00ff00'] }];
  for (const n of [255, 200]) expect(at(pal(n, custom), 7)).toEqual([0, 255, 0]);
  expect(wledCustomPalette({ palette: [0, 0, 0, 0, 255, 255, 0, 0] })?.[15]).toBe('#ff0000');
  expect(wledCustomPalette({ palette: [0, 1] })).toBeNull();
});

test('colors in every form WLED accepts', () => {
  const first = (c: any) => node(one({ col: [c] })).c1;
  expect(first('FFAA00')).toBe('#ffaa00');
  expect(first('10203040')).toBe('#304050'); // white channel added
  expect(first([0, 0, 0, 255])).toBe(undefined); // white: the slot's default, left out
  expect(first({ r: 1, g: 2, b: 3 })).toBe('#010203');
  expect(first(0)).toBe('#000000');
});

test('playlists, off presets and commands are told apart', () => {
  const r = wledPresetsToChromaBay({ 0: {}, 1: { n: 'Look', seg: seg() }, 2: { n: 'Off', on: false }, 3: { n: 'Show', playlist: { ps: [1, 4], dur: [100, 300], transition: [10, 10], repeat: 0 } }, 4: { n: 'Look', seg: seg({ fx: 9 }) }, 5: { n: 'Next', win: 'PL=~' }, 6: { n: 'zero', win: 'A=5&T=0' } });
  expect(r.patterns.map((p) => p.pattern.meta.name)).toEqual(['Look', 'Look 2']);
  expect(r.off).toEqual([2, 6]);
  expect(r.playlists).toEqual([{ id: 3, name: 'Show', presets: [1, 4], seconds: 20, fade: 1 }]);
  expect(wledPresetWarnings(r).join(' ')).toMatch(/Not a look.*Next/);
});

test('an effect with no counterpart says so', () => {
  const r = one({ fx: 122 });
  expect(r.patterns[0].match).toBe('colors');
  expect(wledPresetWarnings(r)[0]).toMatch(/“A”.*Scrolling Text/);
});

test('rejects other files', () => {
  expect(isWledPresets({ hw: {} })).toBe(false);
  expect(() => wledPresetsToChromaBay('[1]')).toThrow(/presets\.json/);
  expect(() => wledPresetsToChromaBay('nope')).toThrow(/isn't JSON/);
});

test('eight segments with palettes still fit', () => {
  const r = wledPresetsToChromaBay({ 1: { n: 'Many', seg: Array.from({ length: 8 }, (_, k) => seg({ start: k * 10, stop: k * 10 + 10, fx: [9, 65, 2, 40, 15, 80, 67, 66][k], pal: 13 + k })) } }, { total: 80 });
  expect(r.patterns).toHaveLength(1);
  expect(r.trimmed).toEqual([]);
  expect(render(node(r), 80, 1, [0, 700]).status).toBe(0);
});
