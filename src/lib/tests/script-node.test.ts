// The Code node in the app: its controls come from the program's params, values survive edits
// by param name, the source never goes to the device, and audio/motion marks follow the code.
import { test, expect } from 'vitest';
import { compileScript } from '../script';
import { scriptSlotParameters, remapSlotValues, scriptNodeValues, stripAppOnlyParams } from '../script/nodeParams';
import { patternUsesAudio, patternUsesMotion } from '../patternAudio';

test('controls are the program\'s params, in its own units', () => {
  const ps = scriptSlotParameters('param speed = 2 in 0..4 "Speed"\nparam on = true\nparam tint = #ff8800\nparam mode = choice("A", "B")\npixel { return x }');
  expect(ps.map((p) => [p.name, p.label, p.type])).toEqual([
    ['p1', 'Speed', 'float'], ['p2', 'On', 'boolean'], ['c1', 'Tint', 'color'], ['p3', 'Mode', 'select'],
  ]);
  expect(ps[0]).toMatchObject({ default: 0.5, min: 0, max: 1, scaled: { lo: 0, hi: 4 } });
  expect(ps[3].options?.map((o) => o.label)).toEqual(['A', 'B']);
});

test('editing the program keeps values by param name (and real value when a range moves)', () => {
  const a = 'param speed = 1 in 0..2\nparam size = 0.5\npixel { return x * speed * size }';
  const b = 'param size = 0.5\nparam speed = 1 in 0..4\nparam extra = 0.25\npixel { return x * speed * size * extra }';
  // In a: speed is p1 (stored 0.75 = 1.5 real), size p2 (stored 0.2).
  const cur: Record<string, number> = { p1: 0.75, p2: 0.2 };
  const v = remapSlotValues(a, b, (s) => cur[s]);
  expect(v.p1).toBeCloseTo(0.2);    // size moved to p1, value kept
  expect(v.p2).toBeCloseTo(0.375);  // speed 1.5 in the new 0..4 range
  expect(v.p3).toBeCloseTo(0.25);   // new param: its default
  expect(v.p4).toBe(0);             // unused slots reset
  expect(v.c1).toBe('#ffffff');
});

test('a new node is the compiled starter program', () => {
  const v = scriptNodeValues();
  expect(v.code).toBe(compileScript(v.src).code);
  expect(v.code.length).toBeGreaterThan(10);
});

test('the source stays in the app; the device gets bytecode', () => {
  const v = scriptNodeValues();
  const pat: { nodes: { t: string; o: number; p: Record<string, any> }[]; meta: any } = { nodes: [{ t: 'plasma', o: 0, p: { speed: 1 } }, { t: 'script', o: 1, p: { ...v } }], meta: { output: 1 } };
  const out = stripAppOnlyParams(pat);
  expect(out.nodes[1].p).not.toHaveProperty('src');
  expect(out.nodes[1].p.code).toBe(v.code);
  expect(out.nodes[0]).toBe(pat.nodes[0]);
  expect(pat.nodes[1].p).toHaveProperty('src'); // the app's copy is untouched
});

test('audio and motion marks follow what the code reads', () => {
  const mk = (src: string) => ({ nodes: [{ t: 'script', o: 0, p: { code: compileScript(src).code } }], meta: { output: 0 } }) as any;
  expect(patternUsesAudio(mk('pixel { return gray(bass) }'))).toBe(true);
  expect(patternUsesMotion(mk('pixel { return gray(bass) }'))).toBe(false);
  expect(patternUsesMotion(mk('pixel { return gray(gravX) }'))).toBe(true);
  expect(patternUsesAudio(mk('pixel { return x }'))).toBe(false);
});
