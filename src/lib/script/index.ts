// ChromaScript: the language of the Code node. Compiles source to the bytecode that
// native/ScriptVM.h runs on the device and in the preview. Reference: documentation/CHROMASCRIPT.md.
import { parse, type Diagnostic } from './parser';
import { lower, FLAG, type ScriptParam, type SymbolInfo } from './lower';
import { generate, toBase64, CodegenError, type CodeStats } from './codegen';

export type { Diagnostic } from './parser';
export type { ScriptParam, SymbolInfo } from './lower';
export type { CodeStats } from './codegen';
export { FLAG } from './lower';

export interface CompileResult {
  ok: boolean;
  /** Base64 bytecode for the node's `code` parameter (empty when !ok). */
  code: string;
  diagnostics: Diagnostic[];
  params: ScriptParam[];
  symbols: SymbolInfo[];
  flags: number;
  stats?: CodeStats;
}

const cache = new Map<string, CompileResult>();

export function compileScript(src: string): CompileResult {
  const hit = cache.get(src);
  if (hit) return hit;
  const result = compileUncached(src);
  if (cache.size > 64) cache.delete(cache.keys().next().value as string);
  cache.set(src, result);
  return result;
}

function dedupe(ds: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return ds.filter((d) => {
    const k = `${d.from}:${d.to}:${d.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }).sort((a, b) => a.from - b.from);
}

function compileUncached(src: string): CompileResult {
  const { program, diagnostics: parseDiags } = parse(src);
  let lr;
  try {
    lr = lower(program);
  } catch (e) {
    return { ok: false, code: '', diagnostics: dedupe([...parseDiags, { from: 0, to: 0, severity: 'error', message: `Compiler error: ${(e as Error).message}` }]), params: [], symbols: [], flags: 0 };
  }
  const diagnostics = dedupe([...parseDiags, ...lr.diagnostics]);
  const base = { params: lr.params, symbols: lr.symbols, flags: lr.flags };
  if (diagnostics.some((d) => d.severity === 'error')) return { ok: false, code: '', diagnostics, ...base };
  try {
    const { bytes, stats } = generate(lr);
    return { ok: true, code: toBase64(bytes), diagnostics, stats, ...base };
  } catch (e) {
    const message = e instanceof CodegenError ? e.message : `Compiler error: ${(e as Error).message}`;
    return { ok: false, code: '', diagnostics: [...diagnostics, { from: 0, to: 0, severity: 'error', message }], ...base };
  }
}

/** Flags of compiled code (FLAG.*) without decoding the whole program: byte 2 of the header. */
export function codeFlags(code: string | undefined | null): number {
  if (!code || code.length < 4) return 0;
  try {
    const head = atob(code.slice(0, 4));
    return head.charCodeAt(0) === 0xc5 ? head.charCodeAt(2) : 0;
  } catch { return 0; }
}
export const codeUsesAudio = (code: string | undefined | null) => (codeFlags(code) & FLAG.AUDIO) !== 0;
export const codeUsesMotion = (code: string | undefined | null) => (codeFlags(code) & FLAG.MOTION) !== 0;
