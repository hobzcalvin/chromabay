// The Code node's parameters as the app shows them. The C++ operator has fixed slots
// (code, src, p1..p8 as 0..1 floats, c1..c4 colors); which slots a program uses, and what
// they're called, comes from its `param` declarations. Everything that lists a node's
// parameters (the node popover, the Interact page, automation) asks for this per-node view
// instead of the raw slot list, so a Code node shows exactly the controls its program declares.
import { compileScript, type ScriptParam } from './index';
import { STARTER } from './examples';
import { parse } from './parser';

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
      return { label: p.label, name: p.slot, type: 'select', default: p.stored,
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
 * The pattern for a device's LIBRARY (a deliberate save, not a live push): each Code node's
 * source rides along as the node-level `s`, which the firmware ignores (so it never parses it
 * into RAM) but keeps, byte for byte, with the saved pattern. Pulling the library back then
 * restores the program (restoreScriptSource), not just its bytecode.
 */
export function withScriptSourceForLibrary<P extends { nodes?: any[] }>(pattern: P): P {
  const stripped = stripAppOnlyParams(pattern);
  if (stripped === pattern) return pattern;
  return {
    ...stripped,
    nodes: stripped.nodes!.map((n, i) => {
      const src = pattern.nodes![i]?.p?.src;
      return n?.t === SCRIPT_TYPE && typeof src === 'string' && src ? { ...n, s: src } : n;
    }),
  };
}

/** A node read back from a device: a Code node's source in `s` goes back into its params. */
export function restoreScriptSource<N extends { t?: string; s?: unknown; p?: Record<string, any> }>(node: N): N {
  if (node?.t !== SCRIPT_TYPE || typeof node.s !== 'string' || node.p?.src) return node;
  const { s, ...rest } = node as any;
  return { ...rest, p: { ...(node.p ?? {}), src: s } };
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

// ── The code is the state ───────────────────────────────────────────────────────────────────
// A param's default in the source IS its value: moving a slider (node popup, Interact page)
// rewrites the number in the code, and the Interact hand toggles `private`. These rewrite only
// the one span they own, and leave the text alone when it already says the same thing.

/** A slider's real value as source text, precise enough for its range and free of float noise. */
export function formatSliderValue(real: number, lo: number, hi: number): string {
  const span = Math.abs(hi - lo) || 1;
  const decimals = Math.max(0, Math.min(6, Math.ceil(3 - Math.log10(span))));
  const v = Number(real.toFixed(decimals));
  return String(Object.is(v, -0) ? 0 : v);
}

const splice = (src: string, from: number, to: number, text: string) => src.slice(0, from) + text + src.slice(to);

/** `src` with the default of the param in `slot` set to the stored node value `stored`. */
export function rewriteParamDefault(src: string, slot: string, stored: any): string {
  const p = scriptParams(src).find((q) => q.slot === slot);
  if (!p) return src;
  const at = p.edit.value;
  const cur = at ? src.slice(at.from, at.to) : null;
  let text: string;
  switch (p.kind) {
    case 'slider': {
      const lo = p.lo!, hi = p.hi!;
      const v = Math.max(0, Math.min(1, Number(stored)));
      if (!Number.isFinite(v)) return src;
      text = formatSliderValue(lo + v * (hi - lo), lo, hi);
      if (cur !== null && formatSliderValue(Number(cur), lo, hi) === text) return src;
      break;
    }
    case 'toggle':
      text = stored === true || Number(stored) >= 0.5 ? 'true' : 'false';
      break;
    case 'color': {
      const hex = String(stored ?? '').toLowerCase();
      if (!/^#[0-9a-f]{6}$/.test(hex) || hex === p.stored) return src;
      text = hex;
      break;
    }
    case 'choice': {
      const n = p.options?.length ?? 0;
      const k = Math.max(0, Math.min(n - 1, Math.round(Number(stored)) || 0));
      if (k === p.stored) return src;
      text = JSON.stringify(p.options![k]);
      if (!at) return p.edit.choiceAt === undefined ? src : splice(src, p.edit.choiceAt, p.edit.choiceAt, `${text} in `);
      break;
    }
    default:
      return src;
  }
  if (!at || cur === text) return src;
  return splice(src, at.from, at.to, text);
}

/** `src` with the param in `slot` on the Interact page (`on`) or marked `private`. */
export function rewriteParamInteractive(src: string, slot: string, on: boolean): string {
  const p = scriptParams(src).find((q) => q.slot === slot);
  if (!p || p.interactive === on) return src;
  if (!on) return splice(src, p.edit.start, p.edit.start, 'private ');
  const priv = p.edit.private!;
  let to = priv.to;
  while (to < src.length && (src[to] === ' ' || src[to] === '\t')) to++;
  return splice(src, priv.from, to, '');
}

/** Slot → whether the program puts it on the Interact page. */
export function scriptInteractiveSlots(src: string | undefined | null): Map<string, boolean> {
  return new Map(scriptParams(src).map((p) => [p.slot, p.interactive]));
}

/** Whether a node parameter name is one of the Code node's param slots. */
export const isScriptSlot = (name: string) => /^(p[1-8]|c[1-4])$/.test(name);

/** The node's name from `name "…"` in its code, if it has one. */
export function scriptName(src: string | undefined | null): string | undefined {
  if (!src) return undefined;
  return compileScript(String(src)).name;
}

/** Turn a name into its source text: one line, no quotes to escape. */
export function cleanNodeName(name: string): string {
  return name.replace(/["\\\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);
}

/** `src` named `name` (rewrites `name "…"`, adds it on the first line, or removes it for ""). */
export function rewriteScriptName(src: string, name: string): string {
  const clean = cleanNodeName(name);
  const decl = parse(src).program.find((t) => t.k === 'name') as { from: number; to: number; valueSpan: { from: number; to: number } } | undefined;
  if (decl) {
    if (!clean) {
      let to = decl.to;
      while (to < src.length && (src[to] === ' ' || src[to] === '\t')) to++;
      if (src[to] === '\n') to++;
      return splice(src, decl.from, to, '');
    }
    return splice(src, decl.valueSpan.from, decl.valueSpan.to, JSON.stringify(clean));
  }
  if (!clean) return src;
  return `name ${JSON.stringify(clean)}\n${src}`;
}

/** What a node is called on screen: a Code node's own name when its code has one. */
export function nodeDisplayLabel(type: string | undefined, label: string | undefined, src: unknown): string {
  if (type === SCRIPT_TYPE && typeof src === 'string') {
    const n = scriptName(src);
    if (n) return n;
  }
  return label ?? '';
}
