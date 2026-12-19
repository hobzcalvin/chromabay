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

test('a Code node shows only the inputs its program reads', async () => {
  const { nodeInputHandles } = await import('../operatorArity');
  const h = (src: string) => nodeInputHandles('script', compileScript(src).code);
  expect(h('pixel { return hsv(x, 1, 1) }')).toEqual([]);
  expect(h('pixel { return in1 }')).toEqual(['input-1']);
  expect(h('pixel { return in2 }')).toEqual(['input-2']);
  expect(h('pixel { return mix(in1, in2, x) }')).toEqual(['input-1', 'input-2']);
  expect(nodeInputHandles('blend')).toEqual(['input-1', 'input-2']);
  expect(nodeInputHandles('plasma')).toEqual([]);
  expect(nodeInputHandles('blur')).toEqual(['input']);
});

test('a new node lands in free space in its lane, not on a node or an edge', async () => {
  const { findFreeLaneY } = await import('../flowStore');
  const n = (id: string, x: number, y: number) => ({ id, position: { x, y }, data: {} }) as any;
  const nodes = [n('a', 25, 0), n('b', 25, 300), n('c', 175, 150)];
  const edges = [{ id: 'e', source: 'a', target: 'b' }] as any;
  const y = findFreeLaneY(nodes, edges, 25, 150);
  expect(y < -74 || y > 374).toBe(true);           // off the a→b edge span
  expect(findFreeLaneY(nodes, [], 25, 150)).toBe(150); // gap between a and b is free without the edge
  expect(findFreeLaneY(nodes, edges, 325, 150)).toBe(150); // other lane unaffected
});

test('the code is the state: control changes rewrite the params\' defaults', async () => {
  const { rewriteParamDefault, rewriteParamInteractive, scriptParams } = await import('../script/nodeParams');
  const src = 'param speed = 0.5 in 0..2 "Speed"  // how fast\nparam on = true\nparam tint = #ff8800\nparam style = choice("A", "B", "C")\npixel { return x * speed }';
  // slider: stored 0..1 → real value, tidy precision, comment untouched
  let s = rewriteParamDefault(src, 'p1', 0.6);
  expect(s.split('\n')[0]).toBe('param speed = 1.2 in 0..2 "Speed"  // how fast');
  expect(rewriteParamDefault(src, 'p1', 0.25 + 1e-9)).toBe(src);  // same value: text untouched
  expect(rewriteParamDefault(src, 'p1', 1 / 3)).toContain('param speed = 0.667 in');
  s = rewriteParamDefault(src, 'p2', 0);
  expect(s).toContain('param on = false');
  s = rewriteParamDefault(src, 'c1', '#00FF00');
  expect(s).toContain('param tint = #00ff00');
  // choice: the old form gains a default; then it's replaced in place
  s = rewriteParamDefault(src, 'p3', 2);
  expect(s).toContain('param style = "C" in choice("A", "B", "C")');
  expect(scriptParams(s).find((p) => p.slot === 'p3')!.stored).toBe(2);
  expect(rewriteParamDefault(s, 'p3', 1)).toContain('param style = "B" in choice(');
  // interactive by default; the hand toggles `private`
  expect(scriptParams(src).every((p) => p.interactive)).toBe(true);
  s = rewriteParamInteractive(src, 'p1', false);
  expect(s.split('\n')[0]).toBe('private param speed = 0.5 in 0..2 "Speed"  // how fast');
  expect(scriptParams(s)[0].interactive).toBe(false);
  expect(rewriteParamInteractive(s, 'p1', true)).toBe(src);
  expect(compileScript(s).ok).toBe(true);
});

test('choice defaults must be one of the options', () => {
  const r = compileScript('param style = "D" in choice("A", "B")\npixel { return style }');
  expect(r.ok).toBe(false);
  expect(r.diagnostics[0].message).toContain('isn\'t one of the choices');
  expect(compileScript('param style = "B" in choice("A", "B")\npixel { return style }').params[0].stored).toBe(1);
});

test('mix() mixes textures as colors', () => {
  expect(compileScript('pixel { return mix(in1, in2, x) }').ok).toBe(true);
});

test('private goes in front of param', () => {
  const r = compileScript('private param seed = 7 in 0..100\npixel { return x * seed }');
  expect(r.ok).toBe(true);
  expect(r.params[0].interactive).toBe(false);
  const bad = compileScript('param seed = 7 in 0..100 private\npixel { return x * seed }');
  expect(bad.diagnostics[0].message).toContain('Write private in front');
  // `private` stays an ordinary name elsewhere
  expect(compileScript('let private = 0.5\npixel { return x * private }').ok).toBe(true);
});

test('a device library keeps the source beside the bytecode, outside the params', async () => {
  const { withScriptSourceForLibrary, restoreScriptSource } = await import('../script/nodeParams');
  const v = scriptNodeValues();
  const pat = { nodes: [{ t: 'plasma', o: 0, p: { speed: 1 } }, { t: 'script', o: 1, p: { ...v } }], meta: { output: 1 } };
  const lib = withScriptSourceForLibrary(pat) as any;
  expect(lib.nodes[1].p).not.toHaveProperty('src');   // never parsed into the device's RAM
  expect(lib.nodes[1].s).toBe(v.src);
  expect(lib.nodes[0]).toBe(pat.nodes[0]);
  const back = restoreScriptSource(lib.nodes[1]);
  expect(back.p.src).toBe(v.src);
  expect(back).not.toHaveProperty('s');
  expect(back.p.code).toBe(v.code);
});
