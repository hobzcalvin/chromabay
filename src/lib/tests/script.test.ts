// ChromaScript: the compiler (src/lib/script) and the VM it targets (native/ScriptVM.h), run
// end to end through the WASM engine: the same C++ the firmware runs.
import { describe, test, expect } from 'vitest';
import { compileScript } from '../script';
import { BUILTINS } from '../script/builtins';
import { EXAMPLES, STARTER } from '../script/examples';

const m: any = globalThis.__wasmModule;

interface RunOpts {
  w?: number; h?: number; times?: number[];
  slots?: number[]; colors?: [number, number, number][];
  in1?: (x: number, y: number) => [number, number, number];
}

/** Compile and render; returns one RGB byte array per time. */
function run(src: string, opts: RunOpts = {}) {
  const res = compileScript(src);
  if (!res.ok) throw new Error(res.diagnostics.map((d) => `${d.message} @${d.from}`).join('\n'));
  return { res, frames: render(res.code, opts) };
}
function render(code: string, { w = 8, h = 4, times = [0], slots = [], colors = [], in1 }: RunOpts = {}) {
  const id = m.ccall('createOperatorInstance', 'number', ['string'], ['script']);
  m.ccall('setOperatorStringParameter', null, ['number', 'number', 'string'], [id, 0, code]);
  slots.forEach((v, i) => m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [id, 2 + i, v]));
  colors.forEach((c, i) => m.ccall('setOperatorColorParameter', null, ['number', 'number', 'number', 'number', 'number'], [id, 10 + i, ...c]));
  const N = w * h * 3;
  const o = m._malloc(N);
  let a = 0;
  if (in1) {
    a = m._malloc(N);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const [r, g, b] = in1(x, y); const k = a + (y * w + x) * 3; m.HEAPU8[k] = r; m.HEAPU8[k + 1] = g; m.HEAPU8[k + 2] = b; }
  }
  const out: Uint8Array[] = [];
  let prev = 0;
  for (const t of times) {
    m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'], [id, a, 0, o, w, h, t, Math.max(1, t - prev)]);
    prev = t;
    out.push(m.HEAPU8.slice(o, o + N));
  }
  const status = m.ccall('getOperatorStatus', 'number', ['number'], [id]);
  m._free(o); if (a) m._free(a);
  m.ccall('destroyOperatorInstance', null, ['number'], [id]);
  return Object.assign(out, { status });
}
const px = (f: Uint8Array, w: number, x: number, y: number) => [f[(y * w + x) * 3], f[(y * w + x) * 3 + 1], f[(y * w + x) * 3 + 2]];
const errors = (src: string) => compileScript(src).diagnostics.filter((d) => d.severity === 'error').map((d) => d.message);

describe('ChromaScript basics', () => {
  test('a pixel block paints by position', () => {
    const { frames } = run('pixel { return rgb(x, y, 0.5) }', { w: 5, h: 3 });
    expect(px(frames[0], 5, 0, 0)).toEqual([0, 0, 128]);
    expect(px(frames[0], 5, 4, 2)).toEqual([255, 255, 128]);
    expect(px(frames[0], 5, 2, 1)).toEqual([128, 128, 128]);
  });

  test('a number output is gray; colors and hex literals', () => {
    expect(px(run('pixel { return 0.25 }').frames[0], 8, 0, 0)).toEqual([64, 64, 64]);
    expect(px(run('pixel { return #ff8000 }').frames[0], 8, 3, 3)).toEqual([255, 128, 0]);
    expect(px(run('#f80').frames[0], 8, 3, 3)).toEqual([255, 136, 0]);
  });

  test('top-level expression is the output (hydra style)', () => {
    const { frames } = run('solid(1, 0, 0).out()');
    expect(px(frames[0], 8, 1, 1)).toEqual([255, 0, 0]);
  });

  test('time moves things', () => {
    const { frames } = run('pixel { return gray(fract(t)) }', { times: [0, 250, 500] });
    expect(frames.map((f) => f[0])).toEqual([0, 64, 128]);
  });

  test('vars keep state across frames; frame block runs once per frame', () => {
    const { frames } = run('var n = 0\nframe { n += 0.1 }\npixel { return gray(n) }', { times: [0, 16, 32] });
    expect(frames.map((f) => f[0])).toEqual([26, 51, 77]);
  });

  test('arrays, loops, functions', () => {
    const src = `
      var a = array(4)
      fn sq(v) { return v * v }
      frame { for k in 0..len(a) { a[k] = sq(k) / 9 } }
      pixel { return gray(a[px]) }`;
    const { frames } = run(src, { w: 4, h: 1 });
    expect(Array.from({ length: 4 }, (_, k) => frames[0][k * 3])).toEqual([0, 28, 113, 255]);
  });

  test('display-sized arrays: array(count) / array(width) fit any display', () => {
    // Each pixel remembers how many frames it has seen: works at any size, and len() is right.
    const src = 'var seen = array(count)\nvar cols = array(width)\npixel {\n  seen[index] += 1\n  cols[px] = len(cols)\n  return gray((seen[index] + len(seen) * 0 + cols[px] * 0) / 5)\n}';
    const r = compileScript(src);
    expect(r.diagnostics).toEqual([]);
    for (const [w, h] of [[10, 10], [100, 50], [60, 1]] as const) {
      const f = render(r.code, { w, h, times: [0, 16, 33] });
      // After 3 frames every pixel has counted 3, including the last one (no wrap-around).
      expect(f[2][0], `${w}x${h}`).toBe(153);
      expect(f[2][(w * h - 1) * 3], `${w}x${h}`).toBe(153);
    }
    const len = compileScript('var a = array(count)\npixel { return gray(len(a) / 1000) }');
    expect(render(len.code, { w: 20, h: 10, times: [0] })[0][0]).toBe(Math.round(0.2 * 255));
  });

  test('a long loop that is not unrolled; break and continue', () => {
    const src = `
      pixel {
        let s = 0
        for k in 0..100 {
          if k % 2 == 0 { continue }
          if k > 20 { break }
          s += k
        }
        return gray(s / 100)
      }`;
    // 1+3+…+19 = 100
    expect(run(src).frames[0][0]).toBe(255);
  });

  test('while loops and early return from a function', () => {
    const src = `
      fn firstOver(limit) {
        let k = 0
        while true {
          if k * k > limit { return k }
          k += 1
        }
        return -1
      }
      pixel { return gray(firstOver(50) / 10) }`;
    expect(run(src).frames[0][0]).toBe(204); // 8
  });

  test('params: slider range, toggle, choice, color', () => {
    const src = `
      param level = 5 in 0..10
      param on = true
      param mode = choice("A", "B", "C")
      param tint = #00ff00
      pixel {
        if mode == "C" { return tint }
        return on ? gray(level / 10) : #ff0000
      }`;
    const res = compileScript(src);
    expect(res.ok).toBe(true);
    expect(res.params.map((p) => [p.name, p.slot, p.stored])).toEqual([
      ['level', 'p1', 0.5], ['on', 'p2', 1], ['mode', 'p3', 0], ['tint', 'c1', '#00ff00'],
    ]);
    expect(render(res.code, { slots: [0.5, 1, 0] })[0][0]).toBe(128);
    expect(render(res.code, { slots: [0.2, 1, 0] })[0][0]).toBe(51);
    expect(px(render(res.code, { slots: [0.2, 0, 1] })[0], 8, 0, 0)).toEqual([255, 0, 0]);
    expect(px(render(res.code, { slots: [0.2, 0, 2], colors: [[0, 0, 255]] })[0], 8, 0, 0)).toEqual([0, 0, 255]);
  });

  test('textures sample inputs; prev feeds back', () => {
    const in1 = (x: number, y: number): [number, number, number] => [x * 30, y * 60, 7];
    const same = run('in1', { w: 6, h: 3, in1 });
    expect(px(same.frames[0], 6, 4, 2)).toEqual([120, 120, 7]);
    const inv = run('in1.invert()', { w: 6, h: 3, in1 });
    expect(px(inv.frames[0], 6, 4, 2)).toEqual([135, 135, 248]);
    // Feedback: each frame adds 0.1 to what was there.
    const fb = run('prev.brightness(0.1)', { times: [0, 16, 32, 48] });
    expect(fb.frames.map((f) => f[0])).toEqual([26, 52, 78, 104]); // each frame passes through 8 bits
  });

  test('hydra chains compile and animate', () => {
    for (const src of [
      'osc(20, 0.1, 1.2).rotate(0.3).kaleid(5)',
      'noise(3, 0.2).color(1, 0.5, 0.2).contrast(1.4)',
      'voronoi(5, 0.3, 0.3).modulate(osc(8), 0.2).hue(0.3)',
      'shape(4, 0.3, 0.1).repeat(3, 3).scrollX(0, 0.1).add(osc(10).thresh(), 0.4)',
      'osc(10).modulateRotate(noise(2), 1).posterize(4).saturate(2).colorama(0.1)',
      'gradient(1).pixelate(4, 4).blend(solid(0, 0, 1)).diff(shape(30)).layer(shape(3).color(1, 0, 0)).mask(shape(50, 0.5))',
      'osc().modulateScale(osc(3)).modulatePixelate(noise(3)).modulateKaleid(osc(2)).modulateScrollX(osc(1)).modulateScrollY(osc(1)).modulateRepeat(noise(2)).modulateHue(osc(5))',
      'osc().shift(0.1).r().scale(1.2, 1, 1).repeatX().repeatY().scroll(0.1, 0.1, 0.1, 0.1).luma(0.2).add(osc(3), 0.5).sub(osc(9), 0.2).mult(osc(4), 0.5)',
      'noise(4).gradmap(#000000, #ff0000, #ffff00)',
    ]) {
      const { frames } = run(src, { w: 12, h: 6, times: [0, 400] });
      expect(frames[0].some((v) => v > 0), src).toBe(true);
      expect(frames[0].some((v, i) => v !== frames[1][i]), src).toBe(true);
    }
  });

  test('osc matches hydra\'s formula', () => {
    const { frames } = run('osc(10, 0, 0)', { w: 16, h: 1 });
    // st.x for pixel 3 of 16 is (3.5 / 16); value = sin(st.x * 10) * 0.5 + 0.5
    const expected = Math.round((Math.sin((3.5 / 16) * 10) * 0.5 + 0.5) * 255);
    expect(Math.abs(frames[0][9] - expected)).toBeLessThanOrEqual(1);
  });

  test('tex(fn) turns a function into a texture', () => {
    const src = 'fn stripes(p) { return gray(square(p.x * 4)) }\ntex(stripes).invert()';
    const { frames } = run(src, { w: 8, h: 1 });
    expect(frames[0][0]).toBe(0);
    expect(frames[0][3 * 3]).toBe(255);
  });

  test('a runaway loop stops at the step budget and reports it', () => {
    const res = compileScript('pixel { let k = 0\n while true { k += 1 }\n return gray(k) }');
    expect(res.ok).toBe(true);
    const out = render(res.code, { w: 2, h: 1 });
    expect(out[0][0]).toBe(0);
    expect(out.status & 2).toBe(2);
  });

  test('bad bytecode is refused, not run', () => {
    const out = render('xyz=', { w: 2, h: 1 });
    expect(out.status & 1).toBe(1);
    expect(out[0].every((v) => v === 0)).toBe(true);
    // Truncated real code is refused too.
    const good = compileScript('pixel { return hsv(x, 1, 1) }').code;
    expect(render(good.slice(0, good.length - 8), { w: 2, h: 1 }).status & 1).toBe(1);
  });
});

describe('ChromaScript semantics', () => {
  const val = (src: string) => run(`pixel { ${src} }`, { w: 1, h: 1 }).frames[0][0];
  test('swizzle swap reads the old values', () => {
    expect(val('let p = vec2(0.2, 0.6)\n p = p.yx\n return gray(p.x)')).toBe(153);
  });
  test('component assignment', () => {
    expect(px(run('pixel { let c = #000000\n c.g = 0.5\n c.rb = vec2(1, 0.25)\n return c }', { w: 1, h: 1 }).frames[0], 1, 0, 0)).toEqual([255, 128, 64]);
  });
  test('a call that changes a var is seen in order', () => {
    const src = 'var g = 0.1\nfn bump() { g += 0.2\n return 0 }\npixel { g = 0.1\n let a = g + bump()\n return gray(a + g) }';
    expect(run(src, { w: 1, h: 1 }).frames[0][0]).toBe(102); // 0.1 + 0 + 0.3
  });
  test('variables set in branches', () => {
    expect(val('let a = 0\n if x > 0.4 { a = 0.5 } else { a = 0.25 }\n return gray(a)')).toBe(128);
  });
  test('early return from a loop inside a function, called twice', () => {
    const src = 'fn find(n) { for k in 0..50 { if k >= n { return k / 50 } }\n return 1 }';
    expect(run(`${src}\npixel { return gray(find(10) + find(20)) }`, { w: 1, h: 1 }).frames[0][0]).toBe(153);
  });
  test('loop counters and nested loops', () => {
    expect(val('let s = 0\n for a in 0..12 { for b in 0..a { s += 1 } }\n return gray(s / 100)')).toBe(168); // 66
  });
  test('top-level let is a formula, worked out where used', () => {
    const { frames } = run('let ramp2 = x * 2\npixel { return gray(ramp2 * 0.5) }', { w: 3, h: 1 });
    expect([frames[0][0], frames[0][3], frames[0][6]]).toEqual([0, 128, 255]);
  });
  test('the frame block runs once per frame even when rendered at two sizes', () => {
    const res = compileScript('var n = 0\nframe { n += 0.1 }\npixel { return gray(n) }');
    const id = m.ccall('createOperatorInstance', 'number', ['string'], ['script']);
    m.ccall('setOperatorStringParameter', null, ['number', 'number', 'string'], [id, 0, res.code]);
    const o = m._malloc(64 * 3);
    const at = (w: number, h: number, t: number) => { m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'], [id, 0, 0, o, w, h, t, 16]); return m.HEAPU8[o]; };
    expect([at(4, 4, 0), at(8, 1, 0), at(4, 4, 16), at(8, 1, 16)]).toEqual([26, 26, 51, 51]);
    m._free(o);
    m.ccall('destroyOperatorInstance', null, ['number'], [id]);
  });
  test('random differs per pixel, hash is repeatable', () => {
    const r = run('pixel { return gray(random()) }', { w: 8, h: 1, times: [0, 16] }).frames;
    expect(new Set(Array.from({ length: 8 }, (_, k) => r[0][k * 3])).size).toBeGreaterThan(4);
    const h = run('pixel { return gray(hash(px, 3)) }', { w: 8, h: 1, times: [0, 16] }).frames;
    expect(Array.from(h[0])).toEqual(Array.from(h[1]));
  });
  test('a long program stays within the registers', () => {
    const chain = Array.from({ length: 12 }, (_, i) => `.modulate(osc(${i + 2}, 0.1, ${i / 10}), 0.05).rotate(${i / 7})`).join('');
    const res = compileScript(`voronoi(4)${chain}.kaleid(4).add(noise(3).color(1, 0, 0), 0.3)`);
    expect(res.diagnostics.filter((d) => d.severity === 'error')).toEqual([]);
  });
});

describe('runaway programs', () => {
  const ENDLESS = 'pixel {\n let a = 0\n while (a < 1) { a = a * 1 }\n return 1\n}';
  test('an endless pixel loop stops, and the frame stays cheap', () => {
    const res = compileScript(ENDLESS);
    expect(res.ok).toBe(true);
    const t0 = performance.now();
    const out = render(res.code, { w: 64, h: 64, times: [0, 16, 32, 48, 64] });
    const ms = (performance.now() - t0) / 5;
    expect(out.status & 2).toBe(2);
    expect(out[4].every((v) => v === 0)).toBe(true);
    // 4,096 pixels x 4,096 instructions would be 16.8 million a frame; it's held to about 300,000.
    expect(ms).toBeLessThan(40);
  });

  test('pixels that finish keep their color after others ran out', () => {
    // The left half never ends; the right half is ordinary.
    const { frames } = run('pixel {\n let a = 0\n while (x < 0.5 && a < 1) { a = a * 1 }\n return 1\n}', { w: 16, h: 8 });
    for (let y = 0; y < 8; y++) { expect(px(frames[0], 16, 2, y)).toEqual([0, 0, 0]); expect(px(frames[0], 16, 13, y)).toEqual([255, 255, 255]); }
  });
});

describe('ChromaScript compiler', () => {
  test('opcodes match the VM', async () => {
    const { readFileSync } = await import('node:fs');
    const vm = readFileSync('native/ScriptVM.h', 'utf8');
    const { OPS } = await import('../script/ir');
    const names: Record<string, string> = { triangle: 'TRI', sstep: 'SSTEP' };
    for (const [name, info] of Object.entries(OPS)) {
      const cName = 'OP_' + (names[name] ?? name.toUpperCase());
      const m = new RegExp(`\\b${cName} = (\\d+)`).exec(vm);
      expect(m, cName).not.toBeNull();
      expect(Number(m![1]), cName).toBe(info.code);
    }
  });

  test('pixel-invariant work is hoisted out of the pixel loop', () => {
    const res = compileScript('param speed = 0.5\npixel { let k = sin(t * speed) * cos(t) + 2\n return gray(x * k) }');
    expect(res.ok).toBe(true);
    // Only the multiply by x (and the output) remain per pixel.
    expect(res.stats!.instructions.pixel).toBeLessThanOrEqual(2);
    expect(res.stats!.instructions.prep).toBeGreaterThan(2);
  });

  test('constants fold away', () => {
    const res = compileScript('pixel { return gray(sin(PI / 2) * 0.5 + 0.25 * 2) }');
    expect(res.stats!.instructions.pixel).toBe(1);
  });

  test('errors point at the problem, with suggestions', () => {
    expect(errors('pixel { return gray(sn(x)) }')[0]).toMatch(/Unknown name 'sn'.*'sin'/);
    expect(errors('pixel { return hsv(x, 1) + vec2(1, 2) }')[0]).toMatch(/Can't add a color and a vec2/);
    expect(errors('frame { let a = x }\npixel { return 0 }')[0]).toMatch(/different for every pixel/);
    expect(errors('fn f(a) { return f(a) }\npixel { return f(1) }')[0]).toMatch(/recursion/);
    expect(errors('param p = 1\npixel { p = 2\n return 0 }')[0]).toMatch(/is a param/);
    expect(errors('osc(10).rotat(1)')[0]).toMatch(/\.rotate\(\)/);
    expect(errors('pixel { return 1 +  }')[0]).toMatch(/Expected a value/);
    expect(errors('')[0]).toMatch(/Nothing to show/);
    expect(errors('param m = choice("A", "B")\npixel { return m == "C" ? 1 : 0 }')[0]).toMatch(/isn't one of the choices/);
  });

  test('unused top-level lets and functions are still checked', () => {
    expect(errors('pixel { return x }\nlet q = sinn(x)')[0]).toMatch(/Unknown name 'sinn'/);
    expect(errors('fn f(a) {\n  if a > 1 { return a * zz }\n  return 0\n}\npixel { return x }')[0]).toMatch(/Unknown name 'zz'/);
    // A function's types depend on its caller: one written for textures isn't wrong unused.
    expect(errors('fn g(tx) { return tx.rotate(1) }\npixel { return x }')).toEqual([]);
    const r = compileScript('let a = 1\nfn g() { return 2 }\npixel { return x }');
    expect(r.ok).toBe(true);
    expect(r.diagnostics.map((d) => d.message)).toEqual(['a is never used', 'g is never used']);
  });

  test('several syntax errors are all reported', () => {
    const e = errors('pixel {\n  let a = 1 1\n  let b = )\n  return a\n}');
    expect(e.length).toBeGreaterThanOrEqual(2);
  });

  test('chains can span lines', () => {
    expect(compileScript('osc(10)\n  .rotate(0.5)\n  .kaleid(3)').ok).toBe(true);
  });

  test('every documented builtin compiles', () => {
    const sample: Record<string, string> = {};
    for (const b of BUILTINS) {
      let src: string;
      if (b.kind === 'keyword') continue;
      if (b.kind === 'variable' || b.kind === 'constant') src = `pixel { return gray(${b.name === 'st' ? 'st.x' : b.name}) }`;
      else if (b.kind === 'texture' && b.name !== 'src') src = b.args ? `${b.name}()` : b.name;
      else if (b.kind === 'texture') src = 'src(in1)';
      else if (b.kind === 'method') {
        const args: string[] = (b.args ?? []).slice(0, b.minArgs ?? b.args?.filter((a) => a.def === undefined).length ?? 0).map((a) => (a.type === 'tex' ? 'osc(3)' : a.type === 'color' ? '#ff0000' : '0.5'));
        if (b.name === 'gradmap') args.push('#ffffff');
        src = b.name === 'at' ? 'pixel { return osc(3).at(0.5, 0.5) }' : `osc(5).${b.name}(${args.join(', ')})`;
      } else {
        const args: string[] = (b.args ?? []).slice(0, b.minArgs ?? b.args?.filter((a) => a.def === undefined).length ?? 0)
          .map((a) => (a.type === 'color' ? '#ff0000' : a.type === 'vec2' ? 'vec2(1, 2)' : a.type === 'tex' ? 'osc()' : a.type === 'array' ? 'arr' : '0.5'));
        if (b.name === 'palette') args.push('#00ff00');
        if (b.name === 'tex') { src = 'fn f(p) { return p.x }\ntex(f)'; }
        else if (b.name === 'array') src = 'var arr = array(4)\npixel { return gray(arr[0]) }';
        else if (b.name === 'len') src = 'var arr = array(4)\npixel { return gray(len(arr)) }';
        else {
          const call = `${b.name}(${args.join(', ')})`;
          src = b.returns === 'tex' ? call : `pixel { let v = ${call}\n return ${b.returns === 'color' ? 'v' : b.returns === 'vec2' ? 'gray(v.x)' : 'gray(v)'} }`;
        }
      }
      sample[b.name + ':' + b.kind] = src;
      const res = compileScript(src);
      expect(res.diagnostics.filter((d) => d.severity === 'error').map((d) => d.message), `${b.name} (${b.kind}): ${src}`).toEqual([]);
      render(res.code, { w: 6, h: 2, times: [0, 30] });
    }
  });

  test('example costs', () => {
    for (const ex of EXAMPLES) {
      const r = compileScript(ex.code);
      console.log(`${ex.name.padEnd(20)} ${String(r.stats!.bytes).padStart(5)} bytes, per pixel ${r.stats!.instructions.pixel}, per frame ${r.stats!.instructions.frame + r.stats!.instructions.prep}, regs ${r.stats!.registers}`);
    }
  });

  test('every example compiles and renders something', () => {
    for (const ex of [...EXAMPLES, { name: 'Starter', code: STARTER }]) {
      const res = compileScript(ex.code);
      // No errors and no warnings: the examples are what people learn from.
      expect(res.diagnostics.map((d) => d.message), ex.name).toEqual([]);
      const slots = res.params.filter((p) => p.slot[0] === 'p').map((p) => p.stored as number);
      const frames = render(res.code, { w: 16, h: 8, times: [0, 500, 1000], slots, in1: (x, y) => [x * 16, y * 30, 128] });
      expect(frames.some((f) => f.some((v) => v > 0)), ex.name).toBe(true);
      expect(frames.status, ex.name).toBe(0);
    }
  });
});
