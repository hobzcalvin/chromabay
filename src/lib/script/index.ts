// ChromaScript: the language of the Code node. Compiles source to the bytecode that
// native/ScriptVM.h runs on the device and in the preview. Reference: documentation/CHROMASCRIPT.md.
import { parse, type Diagnostic } from './parser';
import { lower, FLAG, type ScriptParam, type SymbolInfo } from './lower';
import { generate, toBase64, CodegenError, type CodeStats } from './codegen';

export type { Diagnostic } from './parser';
export type { ScriptParam, SymbolInfo } from './lower';
export type { CodeStats } from './codegen';
export { FLAG } from './lower';
export { codeFlags } from './codeHeader';
import { codeFlags } from './codeHeader';

export interface CompileResult {
  ok: boolean;
  /** Base64 bytecode for the node's `code` parameter (empty when !ok). */
  code: string;
  diagnostics: Diagnostic[];
  params: ScriptParam[];
  symbols: SymbolInfo[];
  flags: number;
  stats?: CodeStats;
  /** The node's name, from `name "…"` (undefined when the code doesn't name it). */
  name?: string;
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
  const names = program.filter((t) => t.k === 'name') as Extract<(typeof program)[number], { k: 'name' }>[];
  const name = names[0]?.value.trim() || undefined;
  for (const n of names.slice(1)) parseDiags.push({ from: n.from, to: n.to, severity: 'error', message: 'A node has one name; remove this one' });
  if (names[0] && !name) parseDiags.push({ from: names[0].from, to: names[0].to, severity: 'warning', message: 'An empty name; write one, or delete the line' });
  let lr;
  try {
    lr = lower(program);
  } catch (e) {
    return { ok: false, code: '', diagnostics: dedupe([...parseDiags, { from: 0, to: 0, severity: 'error', message: `Compiler error: ${(e as Error).message}` }]), params: [], symbols: [], flags: 0, name };
  }
  const diagnostics = dedupe([...parseDiags, ...lr.diagnostics]);
  const base = { params: lr.params, symbols: lr.symbols, flags: lr.flags, name };
  if (diagnostics.some((d) => d.severity === 'error')) return { ok: false, code: '', diagnostics, ...base };
  try {
    const { bytes, stats } = generate(lr);
    return { ok: true, code: toBase64(bytes), diagnostics, stats, ...base };
  } catch (e) {
    const message = e instanceof CodegenError ? e.message : `Compiler error: ${(e as Error).message}`;
    return { ok: false, code: '', diagnostics: [...diagnostics, { from: 0, to: 0, severity: 'error', message }], ...base };
  }
}

export const codeUsesAudio = (code: string | undefined | null) => (codeFlags(code) & FLAG.AUDIO) !== 0;
export const codeUsesMotion = (code: string | undefined | null) => (codeFlags(code) & FLAG.MOTION) !== 0;
