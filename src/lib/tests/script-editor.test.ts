// The Code editor's language help (src/lib/script/editorSupport.ts): which call the cursor is
// in, the docs for the name under it, and what autocomplete offers.
import { test, expect } from 'vitest';
import { EditorState } from '@codemirror/state';
import { CompletionContext } from '@codemirror/autocomplete';
import { callAt, docAt, chromaCompletions } from '../script/editorSupport';
import { compileScript } from '../script';

const at = (src: string) => {
  const pos = src.indexOf('|');
  const doc = src.replace('|', '');
  return { state: EditorState.create({ doc }), pos, doc };
};

test('the call around the cursor and which argument it is on', () => {
  let { state, pos } = at('pixel { return hsv(x, 1|, 1) }');
  expect(callAt(state, pos)?.doc.name).toBe('hsv');
  expect(callAt(state, pos)?.arg).toBe(1);
  ({ state, pos } = at('osc(10, 0.1).rotate(|'));
  expect(callAt(state, pos)?.doc.name).toBe('rotate');
  expect(callAt(state, pos)?.doc.kind).toBe('method');
  // Nested: the innermost open call wins; a closed one doesn't count.
  ({ state, pos } = at('mix(sin(x), |'));
  expect(callAt(state, pos)).toMatchObject({ arg: 1 });
  expect(callAt(state, pos)?.doc.name).toBe('mix');
  ({ state, pos } = at('pixel { return x }|'));
  expect(callAt(state, pos)).toBeNull();
});

test('docs for the name under the cursor: user symbols first, then built-ins', () => {
  const src = 'param speed = 0.5 in 0..2 "Speed"\npixel { return hsv(x * sp|eed, 1, 1) }';
  const { state, pos, doc } = at(src);
  const syms = compileScript(doc).symbols;
  expect(docAt(state, pos, syms)?.html).toMatch(/slider 0\.\.2/);
  const h = at('pixel { return hs|v(x, 1, 1) }');
  expect(docAt(h.state, h.pos, [])?.html).toMatch(/hsv\(h, s = 1, v = 1\)/);
  const m = at('osc(3).kal|eid(4)');
  expect(docAt(m.state, m.pos, [])?.html).toMatch(/\.kaleid/);
});

test('autocomplete: methods after a dot, everything else otherwise', () => {
  const src = (s: string) => at(s);
  const run = (s: string, explicit = false) => {
    const { state, pos, doc } = src(s);
    const syms = compileScript(doc).symbols;
    return chromaCompletions(() => syms)(new CompletionContext(state, pos, explicit));
  };
  const methods = run('osc(10).ro|')!.options.map((o) => o.label);
  expect(methods).toContain('rotate');
  expect(methods).not.toContain('sin');
  const globals = run('param wobble = 1\npixel { return wob| }')!.options.map((o) => o.label);
  expect(globals[0]).toBe('wobble'); // the program's own names come first
  expect(globals).toContain('sin');
  expect(run('// a comm|')).toBeNull();
});
