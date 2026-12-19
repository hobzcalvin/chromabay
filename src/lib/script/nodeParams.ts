// The Code node's parameters as the app shows them. The C++ operator has fixed slots
// (code, src, p1..p8 as 0..1 floats, c1..c4 colors); which slots a program uses, and what
// they're called, comes from its `param` declarations. Everything that lists a node's
// parameters (the node popover, the Interact page, automation) asks for this per-node view
// instead of the raw slot list, so a Code node shows exactly the controls its program declares.
import { compileScript, type ScriptParam } from './index';
import { STARTER } from './examples';

export const SCRIPT_TYPE = 'script';
/** Params the device never needs: the source text lives only in the app. */
export const APP_ONLY_SCRIPT_PARAMS = ['src'];

export interface SlotParameter {
  label: string;
  name: string;
  type: 'float' | 'boolean' | 'select' | 'color';
  default: any;
  min?: number;
  max?: number;
  options?: { value: string; label: string }[];
  /** Sliders store 0..1; the program maps that onto lo..hi. For display only. */
  scaled?: { lo: number; hi: number };
}

/** The program's declared params (a node only ever stores source that compiled). */
export function scriptParams(src: string | undefined | null): ScriptParam[] {
  if (!src) return [];
  return compileScript(String(src)).params;
}

export function slotParameter(p: ScriptParam): SlotParameter {
  switch (p.kind) {
    case 'slider':
      return { label: p.label, name: p.slot, type: 'float', default: p.stored, min: 0, max: 1, scaled: { lo: p.lo!, hi: p.hi! } };
    case 'toggle':
      return { label: p.label, name: p.slot, type: 'boolean', default: p.stored, min: 0, max: 1 };
    case 'choice':
      return { label: p.label, name: p.slot, type: 'select', default: 0,
        options: (p.options ?? []).map((o, i) => ({ value: String(i), label: o })) };
    case 'color':
    default:
      return { label: p.label, name: p.slot, type: 'color', default: p.stored };
  }
}

export function scriptSlotParameters(src: string | undefined | null): SlotParameter[] {
  return scriptParams(src).map(slotParameter);
}

/**
 * New slot values after the program changed from `oldSrc` to `newSrc`: a param that kept its
 * name (and kind, and slot) keeps the user's value; everything else starts at its new default.
 * Slots the new program doesn't use are reset to the operator's defaults (0 / white) so they
 * don't bloat the saved pattern.
 */
export function remapSlotValues(oldSrc: string, newSrc: string, current: (slot: string) => any): Record<string, any> {
  const before = new Map(scriptParams(oldSrc).map((p) => [p.name, p]));
  const out: Record<string, any> = {};
  for (let i = 1; i <= 8; i++) out[`p${i}`] = 0;
  for (let i = 1; i <= 4; i++) out[`c${i}`] = '#ffffff';
  const after = compileScript(newSrc);
  for (const p of after.params) {
    const prev = before.get(p.name);
    let v: any = p.stored;
    if (prev && prev.kind === p.kind) {
      const cur = current(prev.slot);
      if (cur !== undefined) {
        if (p.kind === 'slider' && prev.lo !== undefined && prev.hi !== undefined && p.lo !== undefined && p.hi !== undefined) {
          // Keep the same real value if the range moved (clamped into the new range).
          const real = prev.lo + Number(cur) * (prev.hi - prev.lo);
          v = p.hi === p.lo ? 0 : Math.max(0, Math.min(1, (real - p.lo) / (p.hi - p.lo)));
          if (p.lo === prev.lo && p.hi === prev.hi) v = Number(cur);
        } else if (p.kind === 'choice') {
          v = Math.min(Number(cur) || 0, Math.max(0, (p.options?.length ?? 1) - 1));
        } else v = cur;
      }
    }
    out[p.slot] = v;
  }
  return out;
}

/** Display value of a slot parameter: sliders in the program's own units. */
export function displaySlotValue(p: { scaled?: { lo: number; hi: number } }, stored: number): number {
  return p.scaled ? p.scaled.lo + stored * (p.scaled.hi - p.scaled.lo) : stored;
}

/** Every stored param of a Code node running `src` (which must compile): source, bytecode, slots. */
export function scriptNodeValues(src: string = STARTER, previousSrc = '', current: (slot: string) => any = () => undefined): Record<string, any> {
  const r = compileScript(src);
  return { src, code: r.ok ? r.code : '', ...remapSlotValues(previousSrc, src, current) };
}

/**
 * The pattern as the device gets it: a Code node's source text stays in the app (the device
 * runs the compiled `code`), which keeps BLE pushes and the device's flash small.
 */
export function stripAppOnlyParams<P extends { nodes?: any[] }>(pattern: P): P {
  if (!pattern?.nodes?.some((n) => n?.t === SCRIPT_TYPE && n.p && 'src' in n.p)) return pattern;
  return {
    ...pattern,
    nodes: pattern.nodes!.map((n) => {
      if (n?.t !== SCRIPT_TYPE || !n.p) return n;
      const p = { ...n.p };
      for (const k of APP_ONLY_SCRIPT_PARAMS) delete p[k];
      return { ...n, p };
    }),
  };
}
