// Helpers for the WLED preset tests: render a saved Code node in the WASM engine (the same C++
// the board runs), and build small presets.
import { wledPresetsToChromaBay } from '../../wledPresets';
import { WLED_EFFECTS } from '../../wledTables';

const m: any = globalThis.__wasmModule;
/** Render a pattern's Code node as saved (its slots), at each time; frames plus the VM's status. */
export function render(p: any, w: number, h: number, times: number[]) {
  const id = m.ccall('createOperatorInstance', 'number', ['string'], ['script']);
  m.ccall('setOperatorStringParameter', null, ['number', 'number', 'string'], [id, 0, p.code]);
  for (let k = 1; k <= 8; k++) m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [id, 1 + k, Number(p[`p${k}`] ?? 0)]);
  for (let k = 1; k <= 4; k++) {
    const v = parseInt(String(p[`c${k}`] ?? '#ffffff').slice(1), 16);
    m.ccall('setOperatorColorParameter', null, Array(5).fill('number'), [id, 9 + k, v >> 16, (v >> 8) & 255, v & 255]);
  }
  const N = w * h * 3, o = m._malloc(N);
  const frames = times.map((t, i) => {
    m.ccall('renderOperator', null, Array(8).fill('number'), [id, 0, 0, o, w, h, t, Math.max(1, t - (times[i - 1] ?? 0))]);
    return m.HEAPU8.slice(o, o + N) as Uint8Array;
  });
  const status = m.ccall('getOperatorStatus', 'number', ['number'], [id]);
  m._free(o);
  m.ccall('destroyOperatorInstance', null, ['number'], [id]);
  return { frames, status };
}
export const at = (fr: Uint8Array, k: number) => [...fr.slice(k * 3, k * 3 + 3)];
export const seg = (o: any = {}) => ({ id: 0, start: 0, stop: 30, grp: 1, spc: 0, of: 0, on: true, frz: false, bri: 255, col: [[255, 0, 0], [0, 0, 255], [0, 255, 0]], fx: 0, sx: 128, ix: 128, pal: 0, sel: true, rev: false, mi: false, ...o });
export const one = (o: any = {}, opts: any = {}, pr: any = {}) => wledPresetsToChromaBay({ 0: {}, 1: { on: true, bri: 128, n: 'A', seg: [seg(o)], ...pr } }, opts);
export const node = (r: any, k = 0) => r.patterns[k].pattern.nodes[0].p;


/** Problems with one shard of WLED's effects: each must compile, stay in the step budget and light something. */
export function checkEffects(shard: number, shards: number): string[] {
  const bad: string[] = [];
  let seenFallback = false;
  WLED_EFFECTS.forEach((name, fx) => {
    if (fx % shards !== shard) return;
    const cases = [[{ total: 60 }, 60, 1, 0], [{ total: 60 }, 60, 1, 35], [{ width: 16, height: 16 }, 16, 16, 0], [{ width: 16, height: 16 }, 16, 16, 4]] as const;
    for (const [opts, w, h, pal] of cases) {
      const r = one({ fx, pal, ...(h > 1 ? { stop: 16, startY: 0, stopY: 16 } : { stop: 60 }) }, opts);
      const what = `${fx} ${name} pal ${pal} ${w}x${h}`;
      if (!r.patterns.length) { bad.push(`${what}: did not compile`); continue; }
      // Effects with no counterpart all share one program: once is enough.
      if (r.patterns[0].match === 'colors') { if (seenFallback) return; if (h > 1 && pal === 4) seenFallback = true; }
      const { frames, status } = render(node(r), w, h, [0, 500, 1700, 4000]);
      if (status !== 0) bad.push(`${what}: status ${status}`);
      const silent = /volume|band\(|bass/.test(node(r).src);
      if (!silent && !frames.some((fr) => fr.some((v) => v > 0))) bad.push(`${what}: black`);
    }
  });
  return bad;
}
