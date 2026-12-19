// ChromaScript semantic analysis and lowering: AST → register IR.
//
// Everything is resolved at compile time. Functions are inlined at each call (so a function
// can take or return a texture, and recursion is an error). vec2s and colors become two or
// three scalar registers. Hydra textures are compile-time closures: sampling one emits the
// math for that sample. Along the way the lowering folds constants, shares repeated
// subexpressions, and moves any pixel-block work that is the same for every pixel into the
// `prep` section, which runs once per frame instead of once per pixel.
import type { Expr, Stmt, Top, Span, Diagnostic, ParamEdit } from './parser';
import { VReg, C, R, isConst, fold, OPS, type Operand, type Instr, type Level, type SectionName } from './ir';
import { BUILTINS, builtinDoc, signature, type BuiltinDoc } from './builtins';

// ── values ───────────────────────────────────────────────────────────────
type O2 = [Operand, Operand];
type O3 = [Operand, Operand, Operand];
type FnDecl = Extract<Top, { k: 'fn' }>;
export type Val =
  | { t: 'num'; v: Operand; choice?: string[] }
  | { t: 'vec2'; v: O2 }
  | { t: 'color'; v: O3 }
  | { t: 'tex'; sample: (st: O2) => O3 }
  | { t: 'array'; idx: number; size: number; name: string; dyn?: 'count' | 'width' | 'height' }
  | { t: 'fn'; decl: FnDecl }
  | { t: 'str'; s: string }
  | { t: 'void' }
  | { t: 'error' };
type Scalarish = Extract<Val, { t: 'num' | 'vec2' | 'color' }>;

const TYPE_NAME: Record<string, string> = {
  num: 'a number', vec2: 'a vec2', color: 'a color', tex: 'a texture', array: 'an array', fn: 'a function',
  str: 'a string', void: 'nothing', error: 'an error',
};

export class CompileError extends Error {
  constructor(message: string, public span: Span) { super(message); }
}
class Silent extends Error {} // a value that already failed: don't report again

// Built-in variables the VM writes (ids match ChromaScript::Builtin).
const BUILTIN_VARS: Record<string, { id: number; level: Level; flag?: number }> = {
  x: { id: 0, level: 2 }, y: { id: 1, level: 2 }, u: { id: 2, level: 2 }, v: { id: 3, level: 2 },
  index: { id: 4, level: 2 }, px: { id: 5, level: 2 }, py: { id: 6, level: 2 },
  t: { id: 16, level: 1 }, time: { id: 16, level: 1 }, dt: { id: 17, level: 1 }, width: { id: 18, level: 1 },
  height: { id: 19, level: 1 }, count: { id: 20, level: 1 }, frames: { id: 21, level: 1 },
  volume: { id: 32, level: 1, flag: 8 }, bass: { id: 33, level: 1, flag: 8 }, mid: { id: 34, level: 1, flag: 8 },
  treble: { id: 35, level: 1, flag: 8 }, beat: { id: 36, level: 1, flag: 8 }, beatPhase: { id: 37, level: 1, flag: 8 },
  bpm: { id: 38, level: 1, flag: 8 },
  gravX: { id: 48, level: 1, flag: 16 }, gravY: { id: 49, level: 1, flag: 16 }, gravZ: { id: 50, level: 1, flag: 16 },
  accelX: { id: 51, level: 1, flag: 16 }, accelY: { id: 52, level: 1, flag: 16 }, accelZ: { id: 53, level: 1, flag: 16 },
  turn: { id: 54, level: 1, flag: 16 }, shaking: { id: 55, level: 1, flag: 16 }, spin: { id: 56, level: 1, flag: 16 },
  tap: { id: 57, level: 1, flag: 16 }, shake: { id: 58, level: 1, flag: 16 },
  hour: { id: 64, level: 1, flag: 32 }, minute: { id: 65, level: 1, flag: 32 }, second: { id: 66, level: 1, flag: 32 },
};
const ST_X = 7, ST_Y = 8;
/** Array sizes in the header that follow the display (native/ScriptVM.h ArraySize). */
export const ARR_DISPLAY = { count: 0xffff, width: 0xfffe, height: 0xfffd } as const;
const ARR_DISPLAY_MIN = 0xfffd;

export const FLAG = { IN1: 1, IN2: 2, PREV: 4, AUDIO: 8, MOTION: 16, CLOCK: 32 };

export interface ScriptParam {
  name: string;
  label: string;
  kind: 'slider' | 'toggle' | 'color' | 'choice';
  /** Node parameter that holds it: p1..p8 or c1..c4. */
  slot: string;
  /** Stored default: 0..1 for a slider, 0/1 toggle, option index, '#rrggbb' color. */
  stored: number | string;
  lo?: number;
  hi?: number;
  options?: string[];
  /** On the Interact page (the default); `private` in the code turns it off. */
  interactive: boolean;
  /** Where its default / modifiers sit in the source (for rewriting it from the app). */
  edit: ParamEdit;
  span: Span;
}

export interface SymbolInfo {
  name: string;
  kind: 'param' | 'var' | 'array' | 'let' | 'fn' | 'local';
  detail: string;
  doc?: string;
  from: number;
  to: number;
}

type Binding =
  | { kind: 'val'; val: Val }
  | { kind: 'mut'; type: 'num' | 'vec2' | 'color'; regs: VReg[] }
  | { kind: 'lazy'; e: Expr; name: string }
  | { kind: 'param'; p: ScriptParam; regs: VReg[] };

class Scope {
  vars = new Map<string, Binding>();
  constructor(public parent: Scope | null) {}
  get(name: string): Binding | undefined {
    for (let s: Scope | null = this; s; s = s.parent) { const b = s.vars.get(name); if (b) return b; }
    return undefined;
  }
}

interface FnFrame { resultRegs: VReg[] | null; resultType: Val['t'] | null; exit: number }
interface LoopFrame { brk: number; cont: number }

const titleCase = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());

function hexToRgb(hex: string): [number, number, number] {
  let h = hex.replace('#', '');
  if (h.length === 3) h = h.split('').map((c) => c + c).join('');
  const v = parseInt(h, 16);
  return [((v >> 16) & 255) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
}

// Statement-tree helpers used for decisions made before lowering.
function walkStmts(body: Stmt[], f: (s: Stmt) => void) {
  for (const s of body) {
    f(s);
    if (s.k === 'if') { walkStmts(s.then, f); if (s.else) walkStmts(s.else, f); }
    else if (s.k === 'for' || s.k === 'while') walkStmts(s.body, f);
    else if (s.k === 'block') walkStmts(s.body, f);
  }
}
function walkExpr(e: Expr, f: (e: Expr) => void) {
  f(e);
  switch (e.k) {
    case 'unary': walkExpr(e.e, f); break;
    case 'binary': walkExpr(e.a, f); walkExpr(e.b, f); break;
    case 'ternary': walkExpr(e.c, f); walkExpr(e.a, f); walkExpr(e.b, f); break;
    case 'call': walkExpr(e.callee, f); e.args.forEach((a) => walkExpr(a, f)); break;
    case 'member': walkExpr(e.e, f); break;
    case 'index': walkExpr(e.e, f); walkExpr(e.i, f); break;
    case 'list': e.items.forEach((a) => walkExpr(a, f)); break;
  }
}
function stmtExprs(s: Stmt): Expr[] {
  switch (s.k) {
    case 'let': return [s.e];
    case 'assign': return [s.target, s.e];
    case 'if': return [s.c];
    case 'for': return [s.lo, s.hi];
    case 'while': return [s.c];
    case 'return': return s.e ? [s.e] : [];
    case 'expr': return [s.e];
    default: return [];
  }
}
const assignedRoot = (e: Expr): string | null => (e.k === 'name' ? e.name : e.k === 'member' || e.k === 'index' ? assignedRoot(e.e) : null);
function assignsName(body: Stmt[], name: string): boolean {
  let hit = false;
  walkStmts(body, (s) => { if (s.k === 'assign' && assignedRoot(s.target) === name) hit = true; });
  return hit;
}
function hasLoopJumps(body: Stmt[]): boolean {
  let hit = false;
  const scan = (b: Stmt[]) => {
    for (const s of b) {
      if (s.k === 'break' || s.k === 'continue') hit = true;
      else if (s.k === 'if') { scan(s.then); if (s.else) scan(s.else); }
      else if (s.k === 'block') scan(s.body);
      // nested loops own their breaks
    }
  };
  scan(body);
  return hit;
}
function returnsOnlyAtEnd(body: Stmt[]): boolean {
  let count = 0;
  walkStmts(body, (s) => { if (s.k === 'return') count++; });
  if (count === 0) return true;
  return count === 1 && body.length > 0 && body[body.length - 1].k === 'return';
}

export interface LowerResult {
  sections: Record<SectionName, Instr[]>;
  builtins: Map<number, VReg>;
  params: ScriptParam[];
  paramRegs: Map<string, VReg[]>;
  globals: VReg[];
  arrays: number[];
  flags: number;
  diagnostics: Diagnostic[];
  symbols: SymbolInfo[];
  hasOutput: boolean;
}

export function lower(program: Top[]): LowerResult {
  const lowerer = new Lowerer(program);
  const r = lowerer.run();
  checkUnused(program, lowerer.used, r);
  return r;
}

/**
 * Top-level lets and functions are only compiled where they're used, so one that isn't used
 * yet would hide its mistakes until it is. Compile them once more in a throwaway pixel block
 * to report those, and say they're unused. (A function is tried with x for every argument, a
 * number that isn't constant so no branch is folded away; only its unknown names are
 * reported, since its types depend on what it's called with.)
 */
function checkUnused(program: Top[], used: Set<string>, r: LowerResult) {
  const lets = program.filter((t): t is Extract<Top, { k: 'let' }> => t.k === 'let' && !used.has(t.name));
  const fns = program.filter((t): t is Extract<Top, { k: 'fn' }> => t.k === 'fn' && !used.has(t.name));
  if (!lets.length && !fns.length) return;
  for (const t of [...lets, ...fns]) r.diagnostics.push({ ...t.nameSpan, severity: 'warning', message: `${t.name} is never used` });
  const at = (sp: Span) => ({ from: sp.from, to: sp.to });
  const body: Stmt[] = [
    ...lets.map((t, i): Stmt => ({ k: 'let', name: `__check${i}`, nameSpan: at(t.nameSpan), e: { k: 'name', name: t.name, ...at(t.e) }, ...at(t) })),
    ...fns.map((t, i): Stmt => ({
      k: 'let', name: `__checkfn${i}`, nameSpan: at(t.nameSpan), ...at(t),
      e: { k: 'call', callee: { k: 'name', name: t.name, ...at(t.nameSpan) }, args: t.params.map((p) => ({ k: 'name', name: 'x', ...at(p.span) }) as Expr), argsSpan: at(t.nameSpan), ...at(t.nameSpan) },
    })),
    { k: 'return', e: { k: 'num', v: 0, from: 0, to: 0 }, from: 0, to: 0 },
  ];
  const check: Top[] = program.filter((t) => t.k !== 'pixel' && t.k !== 'frame' && t.k !== 'expr' && t.k !== 'if' && t.k !== 'for'
    && t.k !== 'while' && t.k !== 'assign' && t.k !== 'return' && t.k !== 'block' && t.k !== 'break' && t.k !== 'continue');
  check.push({ k: 'pixel', body, from: 0, to: 0 });
  let diags: Diagnostic[];
  try { diags = new Lowerer(check).run().diagnostics; } catch { return; }
  const known = new Set(r.diagnostics.map((d) => `${d.from}:${d.to}:${d.message}`));
  // A declaration runs up to where the next top-level item starts (spans of blocks can stop
  // at their headers).
  const starts = program.map((t) => t.from).sort((a, b) => a - b);
  const end = (t: Top): number => Math.max(t.to, starts.find((f) => f > t.from) ?? Infinity);
  const inside = (d: Diagnostic, t: Top) => d.from >= t.from && d.to <= end(t);
  for (const d of diags) {
    if (d.severity !== 'error' || known.has(`${d.from}:${d.to}:${d.message}`)) continue;
    if (lets.some((t) => inside(d, t)) || (fns.some((t) => inside(d, t)) && d.message.startsWith('Unknown name'))) r.diagnostics.push(d);
  }
}

class Lowerer {
  sections: Record<SectionName, Instr[]> = { init: [], frame: [], prep: [], pixel: [] };
  cur: SectionName = 'init';
  // Shared-subexpression tables: a stack per section (one level per open block), and one
  // for prep that every pixel block can see.
  cse: Map<string, Operand[]>[] = [new Map()];
  prepCse = new Map<string, Operand[]>();
  cseOf = new Map<VReg, { map: Map<string, Operand[]>; key: string }>();
  labels = 0;
  diagnostics: Diagnostic[] = [];
  symbols: SymbolInfo[] = [];
  flags = 0;
  builtinRegs = new Map<number, VReg>();
  params: ScriptParam[] = [];
  paramRegs = new Map<string, VReg[]>();
  globals: VReg[] = [];
  arrays: number[] = [];
  global = new Scope(null);
  scope = this.global;
  fns = new Map<string, FnDecl>();
  fnStack: string[] = [];
  fnFrames: FnFrame[] = [];
  loops: LoopFrame[] = [];
  lazyStack: string[] = [];
  /** Top-level lets and functions that were compiled somewhere (the rest are checked apart). */
  used = new Set<string>();
  /** Global names the pixel block (or functions it calls) assigns: per-pixel, never hoisted. */
  pixelWrites = new Set<string>();
  inPixelBlock = false;
  hasOutput = false;

  constructor(private program: Top[]) {}

  // ── diagnostics ────────────────────────────────────────────
  err(msg: string, span: Span): never { throw new CompileError(msg, span); }
  warn(msg: string, span: Span) { this.diagnostics.push({ from: span.from, to: span.to, severity: 'warning', message: msg }); }

  guard(f: () => void) {
    const depth = this.cse.length, scope = this.scope, fnDepth = this.fnFrames.length, loops = this.loops.length, fnStack = this.fnStack.length, lazy = this.lazyStack.length;
    try { f(); } catch (e) {
      this.cse.length = depth; this.scope = scope; this.fnFrames.length = fnDepth; this.loops.length = loops;
      this.fnStack.length = fnStack; this.lazyStack.length = lazy;
      if (e instanceof CompileError) this.diagnostics.push({ from: e.span.from, to: e.span.to, severity: 'error', message: e.message });
      else if (!(e instanceof Silent)) throw e;
    }
  }

  // ── emission ───────────────────────────────────────────────
  levelOf(o: Operand): Level { return isConst(o) ? 0 : o.r.level; }
  key(o: Operand): string { return isConst(o) ? `#${o.c}` : `r${o.r.id}.${o.off}`; }

  push(instr: Instr, section: SectionName = this.cur) { this.sections[section].push(instr); }

  /** Emit a pure op: folded if constant, shared if already computed, hoisted out of the pixel
   *  loop if it doesn't depend on the pixel. Returns one operand per result component. */
  op(name: string, args: Operand[], imm?: number): Operand[] {
    const info = OPS[name];
    const size = info.dst as 1 | 3;
    if (args.every(isConst) && imm === undefined) {
      const v = fold(name, args.map((a) => (a as { c: number }).c));
      if (v !== null) return Array.isArray(v) ? v.map(C) : [C(v)];
    }
    const simple = this.simplify(name, args);
    if (simple) return [simple];
    let level: Level = 0;
    for (const a of args) level = Math.max(level, this.levelOf(a)) as Level;
    if (!info.pure) level = this.cur === 'pixel' ? 2 : 1;
    if (level === 0) level = 1; // non-foldable op on constants (noise, hash): compute once per frame
    const section: SectionName = this.cur === 'pixel' && level <= 1 && info.pure ? 'prep' : this.cur;
    const shareable = info.pure && args.every((a) => isConst(a) || !a.r.mutable);
    const key = `${name}:${imm ?? ''}:${args.map((a) => this.key(a)).join(',')}`;
    if (shareable) {
      if (section === 'prep') { const hit = this.prepCse.get(key); if (hit) return hit; }
      else for (let i = this.cse.length - 1; i >= 0; i--) { const hit = this.cse[i].get(key); if (hit) return hit; }
    }
    const dst = new VReg(size, level);
    this.push({ op: name, dst, args, imm }, section);
    const out = size === 3 ? [R(dst, 0), R(dst, 1), R(dst, 2)] : [R(dst)];
    if (shareable) {
      const map = section === 'prep' ? this.prepCse : this.cse[this.cse.length - 1];
      map.set(key, out);
      this.cseOf.set(dst, { map, key });
    }
    return out;
  }
  o1(name: string, ...args: Operand[]): Operand { return this.op(name, args)[0]; }

  /** Identities that make an op unnecessary: x + 0, x * 1, x * 0, mix(a, b, 0), … */
  simplify(name: string, args: Operand[]): Operand | null {
    const k = (o: Operand, v: number) => isConst(o) && o.c === v;
    const [a, b, c] = args;
    switch (name) {
      case 'add': return k(a, 0) ? b : k(b, 0) ? a : null;
      case 'sub': return k(b, 0) ? a : null;
      case 'mul': return k(a, 1) ? b : k(b, 1) ? a : (k(a, 0) || k(b, 0)) ? C(0) : null;
      case 'div': return k(b, 1) ? a : null;
      case 'pow': return k(b, 1) ? a : null;
      case 'mix': return k(c, 0) ? a : k(c, 1) ? b : this.same(a, b) ? a : null;
      case 'sel': return this.same(b, c) ? b : null;
      case 'min': case 'max': return this.same(a, b) ? a : null;
      case 'mov': return null;
    }
    return null;
  }
  same(a: Operand, b: Operand): boolean {
    if (isConst(a) || isConst(b)) return isConst(a) && isConst(b) && a.c === b.c;
    return a.r === b.r && a.off === b.off && !a.r.mutable;
  }

  /** A value that will not change under you: copies mutable registers. */
  snap<T extends Val>(v: T): T {
    if (v.t === 'num') return { ...v, v: this.snapOp(v.v) };
    if (v.t === 'vec2') return { t: 'vec2', v: [this.snapOp(v.v[0]), this.snapOp(v.v[1])] } as T;
    if (v.t === 'color') return { t: 'color', v: [this.snapOp(v.v[0]), this.snapOp(v.v[1]), this.snapOp(v.v[2])] } as T;
    return v;
  }
  snapOp(o: Operand): Operand {
    if (isConst(o) || !o.r.mutable) return o;
    const dst = new VReg(1, o.r.level);
    this.push({ op: 'mov', dst, args: [o] });
    return R(dst);
  }

  /** Store into a mutable register, writing the result straight into it when the value was
   *  just computed for this purpose (so `a = a + 1` is one ADD, not ADD + MOV). */
  store(dst: VReg, src: Operand, mark: number) {
    const list = this.sections[this.cur];
    const last = list[list.length - 1];
    if (dst.size === 1 && !isConst(src) && src.off === 0 && src.r.size === 1 && !src.r.mutable && !src.r.fixed
      && last && last.dst === src.r && list.length - 1 >= mark) {
      last.dst = dst;
      const c = this.cseOf.get(src.r);
      if (c) { c.map.delete(c.key); this.cseOf.delete(src.r); }
      return;
    }
    this.push({ op: 'mov', dst, args: [src] });
  }

  label(): number { return ++this.labels; }
  placeLabel(l: number) { this.push({ op: 'label', args: [], label: l }); }

  withBlock<T>(f: () => T): T {
    this.cse.push(new Map());
    const saved = this.scope;
    this.scope = new Scope(this.scope);
    try { return f(); } finally { this.scope = saved; this.cse.pop(); }
  }

  // ── builtins / params as registers ────────────────────────
  builtinReg(id: number, level: Level): VReg {
    let r = this.builtinRegs.get(id);
    if (!r) { r = new VReg(1, level, 'builtin'); this.builtinRegs.set(id, r); }
    return r;
  }
  needPixel(name: string, span: Span) {
    if (this.cur !== 'pixel') {
      this.err(`${name} is different for every pixel, so it can only be used in pixel { } (or a top-level let or function used there)`, span);
    }
  }

  // ── run ────────────────────────────────────────────────────
  run(): LowerResult {
    const prog = this.program;
    // Pass 1: declarations, so order doesn't matter.
    let pixelCount = 0, frameCount = 0, outputExprs = 0;
    let pSlot = 0, cSlot = 0;
    for (const t of prog) {
      if (t.k === 'fn') {
        if (this.fns.has(t.name)) this.diagnostics.push({ ...t.nameSpan, severity: 'error', message: `There is already a function called ${t.name}` });
        this.fns.set(t.name, t);
        this.global.vars.set(t.name, { kind: 'val', val: { t: 'fn', decl: t } });
        this.symbols.push({ name: t.name, kind: 'fn', detail: `fn ${t.name}(${t.params.map((p) => p.name).join(', ')})`, doc: t.doc, ...t.nameSpan });
      }
    }
    for (const t of prog) {
      if (t.k === 'param') this.guard(() => {
        if (this.global.vars.has(t.name)) this.err(`${t.name} is already defined`, t.nameSpan);
        if (BUILTIN_VARS[t.name] || t.name === 'in1' || t.name === 'in2' || t.name === 'prev') this.warn(`This param hides the built-in ${t.name}`, t.nameSpan);
        const label = t.label ?? titleCase(t.name);
        let p: ScriptParam;
        if (t.def.kind === 'color') {
          if (cSlot >= 4) this.err('Up to 4 color params', t.nameSpan);
          let hex = t.def.hex;
          if (hex.length === 4) hex = '#' + hex.slice(1).split('').map((c) => c + c).join('');
          p = { name: t.name, label, kind: 'color', slot: `c${++cSlot}`, stored: hex.toLowerCase(), interactive: !t.private, edit: t.edit, span: t.nameSpan };
          this.paramRegs.set(p.slot, [new VReg(3, 1, 'param')]);
        } else {
          if (pSlot >= 8) this.err('Up to 8 number, toggle and choice params (and 4 colors)', t.nameSpan);
          const slot = `p${++pSlot}`;
          if (t.def.kind === 'slider') {
            const value = t.def.value;
            const lo = t.lo ?? Math.min(0, value);
            const hi = t.hi ?? (value > 1 ? value * 2 : 1);
            if (!(hi > lo)) this.err('The range must go from low to high, like in 0..10', t);
            if (value < lo || value > hi) this.warn(`The default ${value} is outside ${lo}..${hi}`, t);
            const stored = Math.max(0, Math.min(1, (value - lo) / (hi - lo)));
            p = { name: t.name, label, kind: 'slider', slot, stored: Math.round(stored * 1e6) / 1e6, lo, hi, interactive: !t.private, edit: t.edit, span: t.nameSpan };
          } else if (t.def.kind === 'toggle') {
            p = { name: t.name, label, kind: 'toggle', slot, stored: t.def.value ? 1 : 0, interactive: !t.private, edit: t.edit, span: t.nameSpan };
          } else {
            const d = t.def;
            let k = d.value === undefined ? 0 : d.options.indexOf(d.value);
            if (k < 0) { this.diagnostics.push({ ...d.valueSpan!, severity: 'error', message: `"${d.value}" isn't one of the choices: ${d.options.map((o) => JSON.stringify(o)).join(', ')}` }); k = 0; }
            p = { name: t.name, label, kind: 'choice', slot, stored: k, options: d.options, interactive: !t.private, edit: t.edit, span: t.nameSpan };
          }
          this.paramRegs.set(slot, [new VReg(1, 1, 'param')]);
        }
        this.params.push(p);
        this.global.vars.set(t.name, { kind: 'param', p, regs: this.paramRegs.get(p.slot)! });
        const detail = p.kind === 'slider' ? `param ${t.name}: slider ${p.lo}..${p.hi}` : p.kind === 'choice' ? `param ${t.name}: choice(${p.options!.map((o) => JSON.stringify(o)).join(', ')})` : `param ${t.name}: ${p.kind}`;
        this.symbols.push({ name: t.name, kind: 'param', detail, doc: `"${label}"`, ...t.nameSpan });
      });
      else if (t.k === 'pixel') pixelCount++;
      else if (t.k === 'frame') frameCount++;
      else if (t.k === 'expr') outputExprs++;
    }
    // Top-level lets are named formulas.
    for (const t of prog) {
      if (t.k === 'let') this.guard(() => {
        if (this.global.vars.has(t.name)) this.err(`${t.name} is already defined`, t.nameSpan);
        this.global.vars.set(t.name, { kind: 'lazy', e: t.e, name: t.name });
        this.symbols.push({ name: t.name, kind: 'let', detail: `let ${t.name}`, ...t.nameSpan });
      });
    }
    // What the pixel block writes (following the functions it calls).
    const visited = new Set<string>();
    const scan = (body: Stmt[]) => {
      walkStmts(body, (s) => {
        if (s.k === 'assign') { const n = assignedRoot(s.target); if (n) this.pixelWrites.add(n); }
        for (const e of stmtExprs(s)) walkExpr(e, (x) => {
          if (x.k === 'call' && x.callee.k === 'name') {
            const f = this.fns.get(x.callee.name);
            if (f && !visited.has(f.name)) { visited.add(f.name); scan(f.body); }
          }
        });
      });
    };
    for (const t of prog) if (t.k === 'pixel') scan(t.body);

    // init: `var`s
    this.cur = 'init';
    this.cse = [new Map()];
    for (const t of prog) if (t.k === 'var') this.guard(() => this.declareVar(t));

    // frame
    this.cur = 'frame';
    this.cse = [new Map()];
    if (frameCount > 1) for (const t of prog) if (t.k === 'frame') this.diagnostics.push({ from: t.from, to: t.from + 5, severity: 'error', message: 'Only one frame { } block' });
    for (const t of prog) if (t.k === 'frame') { this.lowerBlock(t.body); break; }

    // pixel
    this.cur = 'pixel';
    this.cse = [new Map()];
    if (pixelCount + outputExprs > 1) {
      for (const t of prog) if (t.k === 'pixel' || t.k === 'expr') this.diagnostics.push({ from: t.from, to: t.k === 'pixel' ? t.from + 5 : t.to, severity: 'error', message: 'There can be only one output: a single pixel { } block or one top-level expression' });
    }
    for (const t of prog) {
      if (t.k === 'pixel') { this.hasOutput = true; this.inPixelBlock = true; this.lowerBlock(t.body); this.inPixelBlock = false; break; }
      if (t.k === 'expr') {
        this.hasOutput = true;
        this.guard(() => {
          const v = this.expr(t.e);
          this.emitOut(v, t.e);
        });
        break;
      }
    }
    for (const t of prog) {
      if (t.k === 'if' || t.k === 'for' || t.k === 'while' || t.k === 'assign' || t.k === 'return' || t.k === 'block' || t.k === 'break' || t.k === 'continue') {
        this.diagnostics.push({ from: t.from, to: t.to, severity: 'error', message: 'Put this inside frame { } (once per frame) or pixel { } (for every pixel)' });
      }
    }
    if (!this.hasOutput && !this.diagnostics.some((d) => d.severity === 'error')) {
      this.diagnostics.push({ from: 0, to: 0, severity: 'error', message: 'Nothing to show yet: add a pixel { } block that returns a color, or end with a texture like osc(10).out()' });
    }
    return {
      sections: this.sections, builtins: this.builtinRegs, params: this.params, paramRegs: this.paramRegs,
      globals: this.globals, arrays: this.arrays, flags: this.flags, diagnostics: this.diagnostics,
      symbols: this.symbols, hasOutput: this.hasOutput,
    };
  }

  declareVar(t: Extract<Top, { k: 'var' }>) {
    if (this.global.vars.has(t.name)) this.err(`${t.name} is already defined`, t.nameSpan);
    // Arrays
    if (t.e.k === 'call' && t.e.callee.k === 'name' && t.e.callee.name === 'array') {
      if (t.e.args.length !== 1) this.err('array(size) takes one number', t.e);
      const a0 = t.e.args[0];
      // array(count) / array(width) / array(height): sized to the display when it runs.
      if (a0.k === 'name' && (a0.name === 'count' || a0.name === 'width' || a0.name === 'height') && !this.scope.get(a0.name)) {
        this.addArray(t.name, 0, t.nameSpan, a0.name);
        return;
      }
      const sz = this.expr(t.e.args[0]);
      if (sz.t !== 'num' || !isConst(sz.v)) this.err('The size of an array must be a plain number, like array(64)', t.e.args[0]);
      const n = Math.floor((sz.v as { c: number }).c);
      if (n < 1 || n > 4096) this.err('An array holds 1 to 4096 numbers', t.e.args[0]);
      this.addArray(t.name, n, t.nameSpan);
      return;
    }
    if (t.e.k === 'list') {
      const items = t.e.items;
      if (items.length < 1 || items.length > 4096) this.err('An array holds 1 to 4096 numbers', t.e);
      const arr = this.addArray(t.name, items.length, t.nameSpan);
      items.forEach((it, i) => {
        const v = this.expr(it);
        if (v.t !== 'num') this.err(`Array items are numbers, not ${TYPE_NAME[v.t]}`, it);
        this.push({ op: 'astore', args: [C(i), v.v], imm: arr.idx });
      });
      return;
    }
    const v = this.expr(t.e);
    if (v.t !== 'num' && v.t !== 'vec2' && v.t !== 'color') this.err(`A var holds a number, vec2 or color, not ${TYPE_NAME[v.t]}`, t.e);
    const level: Level = this.pixelWrites.has(t.name) ? 2 : 1;
    const regs = (v.t === 'num' ? [v.v] : v.v).map(() => { const r = new VReg(1, level, 'global', true, t.name); this.globals.push(r); return r; });
    const ops = v.t === 'num' ? [v.v] : v.v;
    ops.forEach((o, i) => this.push({ op: 'mov', dst: regs[i], args: [o] }));
    this.global.vars.set(t.name, { kind: 'mut', type: v.t, regs });
    this.symbols.push({ name: t.name, kind: 'var', detail: `var ${t.name}: ${v.t === 'num' ? 'number' : v.t}`, ...t.nameSpan });
  }
  addArray(name: string, size: number, span: Span, dyn?: 'count' | 'width' | 'height') {
    const total = this.arrays.reduce((a, b) => a + (b >= ARR_DISPLAY_MIN ? 0 : b), 0) + size;
    if (total > 8192) this.err('Arrays can hold 8192 numbers in total', span);
    if (this.arrays.length >= 255) this.err('Too many arrays', span);
    const val = { t: 'array' as const, idx: this.arrays.length, size, name, dyn };
    this.arrays.push(dyn ? ARR_DISPLAY[dyn] : size);
    this.global.vars.set(name, { kind: 'val', val });
    this.symbols.push({ name, kind: 'array', detail: `var ${name}: array(${dyn ?? size})`, ...span });
    return val;
  }

  // ── statements ─────────────────────────────────────────────
  lowerBlock(body: Stmt[]) {
    this.withBlock(() => this.stmts(body));
  }
  stmts(body: Stmt[]) {
    for (let i = 0; i < body.length; i++) {
      const s = body[i];
      this.guard(() => this.stmt(s, body.slice(i + 1)));
    }
  }

  stmt(s: Stmt, rest: Stmt[]) {
    switch (s.k) {
      case 'let': {
        const mark = this.sections[this.cur].length;
        const v = this.expr(s.e);
        if (v.t === 'void') this.err('This gives no value to store', s.e);
        if (v.t === 'str') this.err('Strings can only label params and pick choices', s.e);
        if (this.scope.vars.has(s.name)) this.err(`${s.name} is already defined in this block`, s.nameSpan);
        const mutable = assignsName(rest, s.name);
        if (mutable) {
          if (v.t !== 'num' && v.t !== 'vec2' && v.t !== 'color') this.err(`Only numbers, vec2s and colors can be changed after let; ${s.name} is ${TYPE_NAME[v.t]}`, s.e);
          const ops = v.t === 'num' ? [v.v] : v.v;
          const level: Level = this.cur === 'pixel' ? 2 : 1;
          const regs = ops.map(() => new VReg(1, level, false, true, s.name));
          const snapped = ops.map((o) => this.snapOp(o));
          snapped.forEach((o, i) => this.store(regs[i], o, ops.length === 1 ? mark : Infinity));
          this.scope.vars.set(s.name, { kind: 'mut', type: v.t, regs });
        } else {
          this.scope.vars.set(s.name, { kind: 'val', val: this.snap(v) });
        }
        if (this.fnStack.length === 0) this.symbols.push({ name: s.name, kind: 'local', detail: `let ${s.name}: ${TYPE_NAME[v.t]}`, ...s.nameSpan });
        return;
      }
      case 'assign': return this.assign(s);
      case 'expr': {
        const e = s.e;
        if (e.k !== 'call') this.err('This value isn\'t used. To set the pixel color, use return', e);
        const v = this.expr(e);
        if (v.t !== 'void' && v.t !== 'error') this.warn('The result of this call isn\'t used', e);
        return;
      }
      case 'block': return this.lowerBlock(s.body);
      case 'if': {
        const c = this.cond(s.c);
        if (isConst(c)) {
          if (c.c !== 0) this.lowerBlock(s.then);
          else if (s.else) this.lowerBlock(s.else);
          return;
        }
        const lElse = this.label(), lEnd = this.label();
        this.push({ op: 'jz', args: [c], label: s.else ? lElse : lEnd });
        this.lowerBlock(s.then);
        if (s.else) {
          this.push({ op: 'jmp', args: [], label: lEnd });
          this.placeLabel(lElse);
          this.lowerBlock(s.else);
        }
        this.placeLabel(lEnd);
        return;
      }
      case 'for': {
        const lo = this.expr(s.lo), hi = this.expr(s.hi);
        if (lo.t !== 'num') this.err(`A loop counts with numbers, not ${TYPE_NAME[lo.t]}`, s.lo);
        if (hi.t !== 'num') this.err(`A loop counts with numbers, not ${TYPE_NAME[hi.t]}`, s.hi);
        // Short loops with fixed bounds are unrolled: the counter becomes a constant in each
        // copy, which usually folds away most of the body.
        if (isConst(lo.v) && isConst(hi.v)) {
          const a = Math.ceil(lo.v.c), b = hi.v.c;
          const iterations = Math.max(0, Math.ceil(b - a));
          if (iterations === 0) return;
          if (iterations <= 8 && !hasLoopJumps(s.body) && !assignsName(s.body, s.v)) {
            for (let k = a; k < b; k++) {
              this.withBlock(() => {
                this.scope.vars.set(s.v, { kind: 'val', val: { t: 'num', v: C(k) } });
                this.stmts(s.body);
              });
            }
            return;
          }
          if (iterations > 100000) this.warn('This loop is very long; it may run out of steps', s);
        }
        const level: Level = this.cur === 'pixel' ? 2 : 1;
        const iv = new VReg(1, level, false, true, s.v);
        const end = this.snapOp(hi.v);
        this.push({ op: 'mov', dst: iv, args: [lo.v] });
        const lTop = this.label(), lCont = this.label(), lEnd = this.label();
        this.push({ op: 'loopstart', args: [] });
        this.placeLabel(lTop);
        const c = this.o1('lt', R(iv), end);
        this.push({ op: 'jz', args: [c], label: lEnd });
        this.loops.push({ brk: lEnd, cont: lCont });
        this.withBlock(() => {
          this.scope.vars.set(s.v, { kind: 'mut', type: 'num', regs: [iv] });
          this.stmts(s.body);
        });
        this.loops.pop();
        this.placeLabel(lCont);
        const mark = this.sections[this.cur].length;
        this.store(iv, this.o1('add', R(iv), C(1)), mark);
        this.push({ op: 'jmp', args: [], label: lTop });
        this.push({ op: 'loopend', args: [] });
        this.placeLabel(lEnd);
        return;
      }
      case 'while': {
        const lTop = this.label(), lEnd = this.label();
        this.push({ op: 'loopstart', args: [] });
        this.placeLabel(lTop);
        // The condition is re-evaluated each turn: don't share it with code before the loop.
        this.cse.push(new Map());
        const c = this.cond(s.c);
        if (isConst(c) && c.c === 0) { this.cse.pop(); this.push({ op: 'loopend', args: [] }); return; }
        if (!isConst(c)) this.push({ op: 'jz', args: [c], label: lEnd });
        this.loops.push({ brk: lEnd, cont: lTop });
        this.lowerBlock(s.body);
        this.loops.pop();
        this.cse.pop();
        this.push({ op: 'jmp', args: [], label: lTop });
        this.push({ op: 'loopend', args: [] });
        this.placeLabel(lEnd);
        return;
      }
      case 'break': case 'continue': {
        const l = this.loops[this.loops.length - 1];
        if (!l) this.err(`${s.k} only works inside a loop`, s);
        this.push({ op: 'jmp', args: [], label: s.k === 'break' ? l.brk : l.cont });
        return;
      }
      case 'return': return this.ret(s);
    }
  }

  ret(s: Extract<Stmt, { k: 'return' }>) {
    const fnFrame = this.fnFrames[this.fnFrames.length - 1];
    if (fnFrame) {
      if (!s.e) {
        if (fnFrame.resultType && fnFrame.resultType !== 'void') this.err('This function returns a value elsewhere; return one here too', s);
        fnFrame.resultType = 'void';
        this.push({ op: 'jmp', args: [], label: fnFrame.exit });
        return;
      }
      const v = this.expr(s.e);
      if (v.t !== 'num' && v.t !== 'vec2' && v.t !== 'color') this.err(`A function that returns from more than one place can only return numbers, vec2s or colors, not ${TYPE_NAME[v.t]}`, s.e);
      if (fnFrame.resultType && fnFrame.resultType !== v.t) this.err(`This function returns ${TYPE_NAME[fnFrame.resultType]} elsewhere but ${TYPE_NAME[v.t]} here`, s.e);
      fnFrame.resultType = v.t;
      const ops = v.t === 'num' ? [v.v] : v.v;
      if (!fnFrame.resultRegs) fnFrame.resultRegs = ops.map(() => new VReg(1, this.cur === 'pixel' ? 2 : 1, false, true));
      const snapped = ops.map((o) => this.snapOp(o));
      snapped.forEach((o, i) => this.push({ op: 'mov', dst: fnFrame.resultRegs![i], args: [o] }));
      this.push({ op: 'jmp', args: [], label: fnFrame.exit });
      return;
    }
    if (this.cur === 'pixel' && this.inPixelBlock) {
      if (!s.e) this.err('Return a color from pixel { }, e.g. return hsv(x, 1, 1)', s);
      this.emitOut(this.expr(s.e), s.e);
      this.push({ op: 'ret', args: [] });
      return;
    }
    if (this.cur === 'frame') {
      if (s.e) this.err('frame { } doesn\'t return a value; use plain return to stop early', s.e);
      this.push({ op: 'ret', args: [] });
      return;
    }
    this.err('return only works in a function, pixel { } or frame { }', s);
  }

  emitOut(v: Val, span: Span) {
    const c = this.toColor(v, span, true);
    this.push({ op: 'out', args: [...c] });
  }

  toColor(v: Val, span: Span, forOutput = false): O3 {
    if (v.t === 'color') return v.v;
    if (v.t === 'num') return [v.v, v.v, v.v];
    if (v.t === 'tex') return v.sample(this.st(span));
    if (v.t === 'error') throw new Silent();
    return this.err(forOutput ? `The output must be a color, a number (gray) or a texture, not ${TYPE_NAME[v.t]}` : `Expected a color but got ${TYPE_NAME[v.t]}`, span);
  }

  st(span: Span): O2 {
    this.needPixel('A texture without .at()', span);
    return [R(this.builtinReg(ST_X, 2)), R(this.builtinReg(ST_Y, 2))];
  }

  cond(e: Expr): Operand {
    const v = this.expr(e);
    if (v.t !== 'num') this.err(`A condition must be a number (0 is false), not ${TYPE_NAME[v.t]}`, e);
    return v.v;
  }

  assign(s: Extract<Stmt, { k: 'assign' }>) {
    const target = s.target;
    const binop = s.op === '=' ? null : s.op.slice(0, -1);
    const mark = this.sections[this.cur].length;
    if (target.k === 'index') {
      const arr = this.expr(target.e);
      if (arr.t !== 'array') this.err(`Only arrays can be indexed with [ ]`, target.e);
      const idx = this.expr(target.i);
      if (idx.t !== 'num') this.err('An array index must be a number', target.i);
      const idxS = this.snapOp(idx.v);
      let v = this.expr(s.e);
      if (binop) v = this.binary(binop, { t: 'num', v: this.op('aload', [idxS], arr.idx)[0] }, v, s);
      if (v.t !== 'num') this.err(`Array items are numbers, not ${TYPE_NAME[v.t]}`, s.e);
      this.push({ op: 'astore', args: [idxS, v.v], imm: arr.idx });
      return;
    }
    let name: string, comps: number[] | null = null;
    if (target.k === 'name') name = target.name;
    else if (target.k === 'member' && target.e.k === 'name') {
      name = target.e.name;
      comps = this.swizzle(target.name, target.e.name, target.nameSpan, true);
    } else return this.err('Can only assign to a variable, an array element, or a part like c.r', target);
    const b = this.scope.get(name);
    if (!b) this.err(this.unknownName(name), target);
    if (b.kind !== 'mut') {
      if (b.kind === 'param') this.err(`${name} is a param: it's set by its control, not by code. Copy it: let my${name[0].toUpperCase()}${name.slice(1)} = ${name}`, target);
      if (b.kind === 'lazy') this.err(`${name} is a top-level let (a formula) and can't be changed. Use var for a value that changes`, target);
      this.err(`${name} can't be changed`, target);
    }
    const curVal: Val = b.type === 'num' ? { t: 'num', v: R(b.regs[0]) } : b.type === 'vec2' ? { t: 'vec2', v: [R(b.regs[0]), R(b.regs[1])] } : { t: 'color', v: [R(b.regs[0]), R(b.regs[1]), R(b.regs[2])] };
    if (comps) {
      if (b.type === 'num') this.err(`${name} is a number; it has no parts`, target);
      const cur = comps.length === 1 ? { t: 'num' as const, v: (curVal as Scalarish & { v: Operand[] }).v[comps[0]] } : null;
      let v = this.expr(s.e);
      if (binop) {
        if (!cur) this.err('Use = to set several parts at once', s);
        v = this.binary(binop, cur, v, s);
      }
      const ops = v.t === 'num' ? Array(comps.length).fill(v.v) : v.t === 'vec2' || v.t === 'color' ? v.v : null;
      if (!ops || ops.length !== comps.length) this.err(`Expected ${comps.length === 1 ? 'a number' : comps.length + ' parts'} for .${target.k === 'member' ? target.name : ''}`, s.e);
      const snapped = ops.map((o: Operand) => this.snapOp(o));
      comps.forEach((ci, k) => this.store(b.regs[ci], snapped[k], comps!.length === 1 ? mark : Infinity));
      return;
    }
    let v = this.expr(s.e);
    if (binop) v = this.binary(binop, curVal, v, s);
    if (v.t === 'error') throw new Silent();
    if (v.t !== b.type) {
      if (v.t === 'num' && b.type !== 'num') v = this.broadcast(v, b.type);
      else this.err(`${name} is ${TYPE_NAME[b.type]}, so it can't be set to ${TYPE_NAME[v.t]}`, s.e);
    }
    const ops = (v as Scalarish).t === 'num' ? [(v as { v: Operand }).v] : (v as { v: Operand[] }).v;
    if (ops.length === 1) this.store(b.regs[0], ops[0], mark);
    else {
      const snapped = ops.map((o) => this.snapOp(o));
      snapped.forEach((o, i) => this.store(b.regs[i], o, Infinity));
    }
  }

  // ── expressions ────────────────────────────────────────────
  unknownName(name: string): string {
    const all = [...this.allNames()];
    const close = all.filter((n) => editDistance(n.toLowerCase(), name.toLowerCase()) <= Math.max(1, Math.floor(name.length / 4))).slice(0, 3);
    return `Unknown name '${name}'` + (close.length ? `. Did you mean ${close.map((c) => `'${c}'`).join(' or ')}?` : '');
  }
  *allNames(): Iterable<string> {
    for (let s: Scope | null = this.scope; s; s = s.parent) yield* s.vars.keys();
    for (const b of BUILTINS) if (b.kind !== 'keyword') yield b.name;
  }

  name(name: string, span: Span): Val {
    const b = this.scope.get(name);
    if (b) {
      if (b.kind === 'val') return b.val;
      if (b.kind === 'mut') {
        const r = b.regs.map((x) => R(x));
        return b.type === 'num' ? { t: 'num', v: r[0] } : b.type === 'vec2' ? { t: 'vec2', v: [r[0], r[1]] } : { t: 'color', v: [r[0], r[1], r[2]] };
      }
      if (b.kind === 'param') return this.paramVal(b.p, b.regs);
      if (b.kind === 'lazy') {
        this.used.add(name);
        if (this.lazyStack.includes(name)) this.err(`${name} is defined in terms of itself`, span);
        this.lazyStack.push(name);
        const saved = this.scope;
        this.scope = this.global;
        try {
          const v = this.expr(b.e);
          if (v.t === 'error') throw new Silent();
          return v;
        } finally { this.scope = saved; this.lazyStack.pop(); }
      }
    }
    switch (name) {
      case 'PI': return { t: 'num', v: C(Math.PI) };
      case 'TAU': return { t: 'num', v: C(Math.PI * 2) };
      case 'st': this.needPixel('st', span); return { t: 'vec2', v: [R(this.builtinReg(ST_X, 2)), R(this.builtinReg(ST_Y, 2))] };
      case 'dist': {
        this.needPixel('dist', span);
        const u = R(this.builtinReg(2, 2)), v = R(this.builtinReg(3, 2));
        return { t: 'num', v: this.o1('sqrt', this.o1('add', this.o1('mul', u, u), this.o1('mul', v, v))) };
      }
      case 'angle': {
        this.needPixel('angle', span);
        const u = R(this.builtinReg(2, 2)), v = R(this.builtinReg(3, 2));
        return { t: 'num', v: this.o1('fract', this.o1('mul', this.o1('atan2', v, u), C(1 / (2 * Math.PI)))) };
      }
      case 'in1': case 'in2': case 'prev': {
        const src = name === 'in1' ? 1 : name === 'in2' ? 2 : 3;
        this.flags |= src === 1 ? FLAG.IN1 : src === 2 ? FLAG.IN2 : FLAG.PREV;
        return { t: 'tex', sample: (st) => this.op('sample', st, src) as O3 };
      }
    }
    const bv = BUILTIN_VARS[name];
    if (bv) {
      if (bv.level === 2) this.needPixel(name, span);
      if (bv.flag) this.flags |= bv.flag;
      return { t: 'num', v: R(this.builtinReg(bv.id, bv.level)) };
    }
    const doc = builtinDoc(name, 'call');
    if (doc && (doc.kind === 'function' || doc.kind === 'texture')) {
      if (doc.kind === 'texture' && (doc.minArgs ?? 0) === 0) return this.callBuiltin(name, [], span, span);
      this.err(`${name} is a function: call it like ${signature(doc)}`, span);
    }
    return this.err(this.unknownName(name), span);
  }

  paramVal(p: ScriptParam, regs: VReg[]): Val {
    const r = regs[0];
    if (p.kind === 'color') return { t: 'color', v: [R(r, 0), R(r, 1), R(r, 2)] };
    if (p.kind === 'slider') {
      if (p.lo === 0 && p.hi === 1) return { t: 'num', v: R(r) };
      return { t: 'num', v: this.o1('add', C(p.lo!), this.o1('mul', R(r), C(p.hi! - p.lo!))) };
    }
    if (p.kind === 'choice') return { t: 'num', v: this.o1('floor', this.o1('clamp', R(r), C(0), C(p.options!.length - 1))), choice: p.options };
    return { t: 'num', v: R(r) };
  }

  expr(e: Expr): Val {
    switch (e.k) {
      case 'num': return { t: 'num', v: C(e.v) };
      case 'bool': return { t: 'num', v: C(e.v ? 1 : 0) };
      case 'color': { const [r, g, b] = hexToRgb(e.hex); return { t: 'color', v: [C(r), C(g), C(b)] }; }
      case 'str': return { t: 'str', s: e.v };
      case 'name': return this.name(e.name, e);
      case 'list': return this.err('A list of numbers [ … ] can only start an array: var name = [1, 2, 3]', e);
      case 'unary': {
        const v = this.expr(e.e);
        if (v.t === 'error') throw new Silent();
        if (e.op === '-') {
          if (v.t === 'num' || v.t === 'vec2' || v.t === 'color') return this.mapv(v, (o) => this.o1('neg', o));
          this.err(`Can't negate ${TYPE_NAME[v.t]}`, e);
        }
        if (v.t !== 'num') this.err(`'not' works on numbers, not ${TYPE_NAME[v.t]}`, e);
        return { t: 'num', v: this.o1('not', v.v) };
      }
      case 'binary': {
        if (e.op === '&&' || e.op === '||') {
          const a = this.expr(e.a), b = this.expr(e.b);
          if (a.t !== 'num' || b.t !== 'num') this.err(`'${e.op === '&&' ? 'and' : 'or'}' works on numbers`, e);
          return { t: 'num', v: this.o1(e.op === '&&' ? 'and' : 'or', a.v, b.v) };
        }
        let a = this.expr(e.a);
        if (this.hasCall(e.b)) a = this.snap(a);
        const b = this.expr(e.b);
        return this.binary(e.op, a, b, e);
      }
      case 'ternary': {
        const c = this.cond(e.c);
        if (isConst(c)) return this.expr(c.c !== 0 ? e.a : e.b);
        const a = this.expr(e.a), b = this.expr(e.b);
        if (a.t === 'error' || b.t === 'error') throw new Silent();
        if (a.t === 'tex' || b.t === 'tex') {
          const ta = this.asTex(a, e.a), tb = this.asTex(b, e.b);
          const cs = this.snapOp(c);
          return { t: 'tex', sample: (st) => { const x = ta.sample(st), y = tb.sample(st); return [0, 1, 2].map((i) => this.o1('sel', cs, x[i], y[i])) as O3; } };
        }
        let [aa, bb] = [a, b];
        if (aa.t === 'num' && bb.t !== 'num' && (bb.t === 'vec2' || bb.t === 'color')) aa = this.broadcast(aa, bb.t);
        if (bb.t === 'num' && aa.t !== 'num' && (aa.t === 'vec2' || aa.t === 'color')) bb = this.broadcast(bb, aa.t);
        if (aa.t !== bb.t || (aa.t !== 'num' && aa.t !== 'vec2' && aa.t !== 'color')) this.err(`Both sides of ?: must be the same kind of value (got ${TYPE_NAME[a.t]} and ${TYPE_NAME[b.t]})`, e);
        return this.zip(aa as Scalarish, bb as Scalarish, (x, y) => this.o1('sel', c, x, y));
      }
      case 'member': return this.member(e);
      case 'index': {
        const arr = this.expr(e.e);
        if (arr.t === 'vec2' || arr.t === 'color') {
          const i = this.expr(e.i);
          if (i.t !== 'num' || !isConst(i.v)) this.err('Index a vec2 or color with a plain number, or use .x/.r', e.i);
          const k = Math.floor(i.v.c);
          if (k < 0 || k >= arr.v.length) this.err(`Index ${k} is out of range`, e.i);
          return { t: 'num', v: arr.v[k] };
        }
        if (arr.t !== 'array') this.err(`Only arrays can be indexed with [ ], not ${TYPE_NAME[arr.t]}`, e.e);
        const i = this.expr(e.i);
        if (i.t !== 'num') this.err('An array index must be a number', e.i);
        return { t: 'num', v: this.op('aload', [i.v], arr.idx)[0] };
      }
      case 'call': return this.call(e);
    }
  }

  hasCall(e: Expr): boolean {
    let hit = false;
    walkExpr(e, (x) => { if (x.k === 'call' && x.callee.k === 'name' && this.fns.has(x.callee.name)) hit = true; });
    return hit;
  }

  asTex(v: Val, span: Span): Extract<Val, { t: 'tex' }> {
    if (v.t === 'tex') return v;
    if (v.t === 'color' || v.t === 'num') {
      const c = this.snap(v);
      const col: O3 = c.t === 'num' ? [c.v, c.v, c.v] : (c as { v: O3 }).v;
      return { t: 'tex', sample: () => col };
    }
    if (v.t === 'error') throw new Silent();
    return this.err(`Expected a texture but got ${TYPE_NAME[v.t]}`, span);
  }

  swizzle(name: string, ofName: string, span: Span, forAssign = false): number[] {
    const idx: Record<string, number> = { x: 0, y: 1, z: 2, r: 0, g: 1, b: 2 };
    const out: number[] = [];
    for (const ch of name) {
      if (!(ch in idx)) this.err(`Unknown part .${name} of ${ofName}: use x, y (vec2) or r, g, b (color)`, span);
      out.push(idx[ch]);
    }
    if (out.length > 3) this.err('A swizzle has at most 3 parts', span);
    if (forAssign && new Set(out).size !== out.length) this.err('Each part can be set only once', span);
    return out;
  }

  member(e: Extract<Expr, { k: 'member' }>): Val {
    const v = this.expr(e.e);
    if (v.t === 'error') throw new Silent();
    if (v.t === 'vec2' || v.t === 'color') {
      const comps = this.swizzle(e.name, 'this value', e.nameSpan);
      for (const c of comps) if (c >= v.v.length) this.err(`A vec2 has only .x and .y`, e.nameSpan);
      const ops = comps.map((c) => v.v[c]);
      if (ops.length === 1) return { t: 'num', v: ops[0] };
      if (ops.length === 2) return { t: 'vec2', v: [ops[0], ops[1]] };
      return { t: 'color', v: [ops[0], ops[1], ops[2]] };
    }
    if (v.t === 'tex') {
      const doc = builtinDoc(e.name, 'method');
      if (doc) this.err(`.${e.name} is a texture method: call it, like ${signature(doc)}`, e.nameSpan);
      this.err(`Textures have no .${e.name}`, e.nameSpan);
    }
    if (v.t === 'num') this.err(`A number has no .${e.name}`, e.nameSpan);
    return this.err(`${TYPE_NAME[v.t]} has no .${e.name}`, e.nameSpan);
  }

  broadcast(v: Extract<Val, { t: 'num' }>, to: 'vec2' | 'color'): Scalarish {
    return to === 'vec2' ? { t: 'vec2', v: [v.v, v.v] } : { t: 'color', v: [v.v, v.v, v.v] };
  }
  mapv(v: Scalarish, f: (o: Operand) => Operand): Scalarish {
    if (v.t === 'num') return { t: 'num', v: f(v.v) };
    if (v.t === 'vec2') return { t: 'vec2', v: [f(v.v[0]), f(v.v[1])] };
    return { t: 'color', v: [f(v.v[0]), f(v.v[1]), f(v.v[2])] };
  }
  zip(a: Scalarish, b: Scalarish, f: (x: Operand, y: Operand) => Operand): Scalarish {
    if (a.t === 'num' && b.t === 'num') return { t: 'num', v: f(a.v, b.v) };
    const n = a.t === 'num' ? (b as { v: Operand[] }).v.length : (a as { v: Operand[] }).v.length;
    const get = (x: Scalarish, i: number) => (x.t === 'num' ? x.v : x.v[i]);
    const ops = Array.from({ length: n }, (_, i) => f(get(a, i), get(b, i)));
    return n === 2 ? { t: 'vec2', v: [ops[0], ops[1]] } : { t: 'color', v: [ops[0], ops[1], ops[2]] };
  }
  /** Same kind of value, broadcasting a number to the other side's shape. */
  compat(a: Val, b: Val, what: string, span: Span): [Scalarish, Scalarish] {
    if (a.t === 'error' || b.t === 'error') throw new Silent();
    const ok = (v: Val): v is Scalarish => v.t === 'num' || v.t === 'vec2' || v.t === 'color';
    if (!ok(a) || !ok(b)) this.err(`Can't ${what} ${TYPE_NAME[a.t]} and ${TYPE_NAME[b.t]}`, span);
    if (a.t !== 'num' && b.t !== 'num' && a.t !== b.t) this.err(`Can't ${what} ${TYPE_NAME[a.t]} and ${TYPE_NAME[b.t]}`, span);
    return [a, b];
  }

  binary(op: string, a: Val, b: Val, span: Span): Val {
    if (a.t === 'error' || b.t === 'error') throw new Silent();
    if ((op === '==' || op === '!=') && (a.t === 'str' || b.t === 'str')) {
      const [p, s] = a.t === 'str' ? [b, a] : [a, b];
      if (p.t !== 'num' || !p.choice || s.t !== 'str') this.err('Only a choice param can be compared with a string', span);
      const k = p.choice.indexOf(s.s);
      if (k < 0) this.err(`"${s.s}" isn't one of the choices: ${p.choice.map((o) => JSON.stringify(o)).join(', ')}`, span);
      return { t: 'num', v: this.o1(op === '==' ? 'eq' : 'ne', p.v, C(k)) };
    }
    if (a.t === 'tex' || b.t === 'tex') {
      const map: Record<string, string> = { '+': 'add', '-': 'sub', '*': 'mult' };
      this.err(`Use texture methods to combine textures${map[op] ? `, e.g. .${map[op]}(other)` : ''}`, span);
    }
    const arith: Record<string, string> = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'mod', '**': 'pow' };
    const cmp: Record<string, string> = { '<': 'lt', '<=': 'le', '==': 'eq', '!=': 'ne' };
    if (arith[op]) {
      const [x, y] = this.compat(a, b, op === '+' ? 'add' : op === '-' ? 'subtract' : op === '*' ? 'multiply' : 'divide', span);
      return this.zip(x, y, (p, q) => this.o1(arith[op], p, q));
    }
    if (a.t !== 'num' || b.t !== 'num') this.err(`'${op}' compares numbers, not ${TYPE_NAME[a.t]} and ${TYPE_NAME[b.t]}`, span);
    if (op === '>') return { t: 'num', v: this.o1('lt', b.v, a.v) };
    if (op === '>=') return { t: 'num', v: this.o1('le', b.v, a.v) };
    return { t: 'num', v: this.o1(cmp[op], a.v, b.v) };
  }

  // ── calls ──────────────────────────────────────────────────
  call(e: Extract<Expr, { k: 'call' }>): Val {
    if (e.callee.k === 'member') {
      const recv = this.expr(e.callee.e);
      return this.method(recv, e.callee.name, e.args, e, e.callee.nameSpan);
    }
    if (e.callee.k !== 'name') this.err('Only named functions can be called', e.callee);
    const name = e.callee.name;
    const b = this.scope.get(name);
    if (b) {
      if (b.kind === 'val' && b.val.t === 'fn') return this.callUser(b.val.decl, e.args.map((a) => this.expr(a)), e);
      if (!builtinDoc(name, 'call')) this.err(`${name} isn't a function`, e.callee);
    }
    return this.callBuiltin(name, e.args, e, e.callee);
  }

  callUser(decl: FnDecl, args: Val[], span: Span): Val {
    if (args.length !== decl.params.length) this.err(`${decl.name} takes ${decl.params.length} argument${decl.params.length === 1 ? '' : 's'} (${decl.params.map((p) => p.name).join(', ')}), not ${args.length}`, span);
    if (this.fnStack.includes(decl.name)) this.err(`${decl.name} calls itself; recursion isn't supported (every call is inlined)`, span);
    if (this.fnStack.length > 32) this.err('Functions are nested too deeply', span);
    for (const a of args) if (a.t === 'error') throw new Silent();
    this.used.add(decl.name);
    this.fnStack.push(decl.name);
    const savedScope = this.scope;
    this.scope = new Scope(this.global);
    this.cse.push(new Map());
    const savedInPixel = this.inPixelBlock;
    this.inPixelBlock = false;
    try {
      decl.params.forEach((p, i) => {
        const v = this.snap(args[i]);
        if (assignsName(decl.body, p.name) && (v.t === 'num' || v.t === 'vec2' || v.t === 'color')) {
          const ops = v.t === 'num' ? [v.v] : v.v;
          const regs = ops.map(() => new VReg(1, this.cur === 'pixel' ? 2 : 1, false, true, p.name));
          ops.forEach((o, k) => this.push({ op: 'mov', dst: regs[k], args: [o] }));
          this.scope.vars.set(p.name, { kind: 'mut', type: v.t, regs });
        } else this.scope.vars.set(p.name, { kind: 'val', val: v });
      });
      const body = decl.body;
      if (returnsOnlyAtEnd(body)) {
        const last = body[body.length - 1];
        const hasRet = last && last.k === 'return';
        this.stmtsStrict(hasRet ? body.slice(0, -1) : body);
        if (hasRet && last.k === 'return') {
          if (!last.e) return { t: 'void' };
          const v = this.expr(last.e);
          if (v.t === 'error') throw new Silent();
          return v;
        }
        return { t: 'void' };
      }
      const frame: FnFrame = { resultRegs: null, resultType: null, exit: this.label() };
      this.fnFrames.push(frame);
      this.stmtsStrict(body);
      this.fnFrames.pop();
      this.placeLabel(frame.exit);
      if (!frame.resultRegs || frame.resultType === 'void') return { t: 'void' };
      const r = frame.resultRegs.map((x) => R(x));
      const val: Val = frame.resultType === 'num' ? { t: 'num', v: r[0] } : frame.resultType === 'vec2' ? { t: 'vec2', v: [r[0], r[1]] } : { t: 'color', v: [r[0], r[1], r[2]] };
      return this.snap(val);
    } finally {
      this.scope = savedScope;
      this.cse.pop();
      this.fnStack.pop();
      this.inPixelBlock = savedInPixel;
    }
  }
  /** Statements of an inlined function: an error inside is reported at the call too. */
  stmtsStrict(body: Stmt[]) {
    for (let i = 0; i < body.length; i++) this.stmt(body[i], body.slice(i + 1));
  }

  args(name: string, doc: BuiltinDoc, args: Expr[], span: Span): Val[] {
    const max = doc.args!.length;
    const variadic = doc.args!.some((a) => a.name.endsWith('…'));
    const min = doc.minArgs ?? doc.args!.filter((a) => a.def === undefined).length;
    if (args.length < min || (!variadic && args.length > max)) {
      this.err(`${signature(doc)} takes ${min === max ? max : `${min} to ${max}`} argument${max === 1 ? '' : 's'}, not ${args.length}`, span);
    }
    const vals = args.map((a) => this.expr(a));
    for (const v of vals) if (v.t === 'error') throw new Silent();
    // Fill defaults
    for (let i = vals.length; i < max; i++) {
      const d = doc.args![i];
      if (d.def !== undefined) vals.push({ t: 'num', v: C(d.def) });
    }
    void name;
    return vals;
  }
  num(v: Val, span: Span, what = 'a number'): Operand {
    if (v.t === 'num') return v.v;
    if (v.t === 'error') throw new Silent();
    return this.err(`Expected ${what} but got ${TYPE_NAME[v.t]}`, span);
  }
  scalarish(v: Val, span: Span): Scalarish {
    if (v.t === 'num' || v.t === 'vec2' || v.t === 'color') return v;
    if (v.t === 'error') throw new Silent();
    return this.err(`Expected a number, vec2 or color but got ${TYPE_NAME[v.t]}`, span);
  }
  vec2Of(v: Val, span: Span): O2 {
    if (v.t === 'vec2') return v.v;
    return this.err(`Expected a vec2 but got ${TYPE_NAME[v.t]}`, span);
  }

  callBuiltin(name: string, argExprs: Expr[], span: Span, nameSpan: Span): Val {
    const doc = builtinDoc(name, 'call');
    if (!doc || (doc.kind !== 'function' && doc.kind !== 'texture')) {
      if (builtinDoc(name, 'method')) this.err(`${name} is a texture method: write it after a texture, like osc().${name}()`, nameSpan);
      if (BUILTIN_VARS[name] || builtinDoc(name)) this.err(`${name} is a value, not a function`, nameSpan);
      this.err(this.unknownName(name), nameSpan);
    }
    const at = (i: number) => argExprs[i] ?? span;
    // A few take things other than plain values.
    if (name === 'tex') {
      if (argExprs.length !== 1) this.err('tex(fn) takes one function', span);
      const f = this.expr(argExprs[0]);
      if (f.t !== 'fn') this.err('tex() takes the name of a function of one vec2, like tex(myPattern)', at(0));
      if (f.decl.params.length !== 1) this.err(`${f.decl.name} must take one argument (a vec2 position) to be a texture`, at(0));
      return { t: 'tex', sample: (st) => this.toColor(this.callUser(f.decl, [{ t: 'vec2', v: st }], span), span) };
    }
    if (name === 'len') {
      const a = argExprs.length === 1 ? this.expr(argExprs[0]) : this.err('len(array) takes one array', span);
      if (a.t !== 'array') this.err('len() takes an array', at(0));
      // A display-sized array's length is known only on the device (and may be capped there).
      if (a.dyn) return { t: 'num', v: this.op('alen', [], a.idx)[0] };
      return { t: 'num', v: C(a.size) };
    }
    if (name === 'array') this.err('array(size) only works as a top-level var: var name = array(16)', span);
    if (name === 'src') {
      if (argExprs.length !== 1) this.err('src(texture) takes one texture', span);
      return this.asTex(this.expr(argExprs[0]), at(0));
    }
    if (name === 'solid' && argExprs.length === 1) {
      const c = this.expr(argExprs[0]);
      if (c.t === 'color') { const s = this.snap(c); return { t: 'tex', sample: () => s.v }; }
    }
    if (name === 'palette') {
      if (argExprs.length < 3 || argExprs.length > 9) this.err('palette(t, color1, color2, …) takes a position and 2 to 8 colors', span);
      const vals = argExprs.map((a) => this.expr(a));
      const tt = this.num(vals[0], at(0));
      const cols = vals.slice(1).map((v, i) => this.toColor(v, at(i + 1)));
      return { t: 'color', v: this.paletteAt(tt, cols) };
    }
    const vals = this.args(name, doc, argExprs, span);
    const N = (i: number) => this.num(vals[i], at(i));
    const o1 = (op: string, ...a: Operand[]) => this.o1(op, ...a);
    const unaryMap: Record<string, string> = {
      sin: 'sin', cos: 'cos', tan: 'tan', asin: 'asin', acos: 'acos', atan: 'atan', abs: 'abs', sign: 'sign',
      floor: 'floor', ceil: 'ceil', round: 'round', fract: 'fract', sqrt: 'sqrt', exp: 'exp', log: 'log', log2: 'log2',
      wave: 'wave', triangle: 'tri',
    };
    if (unaryMap[name]) return this.mapv(this.scalarish(vals[0], at(0)), (o) => o1(unaryMap[name], o));
    const binMap: Record<string, string> = { min: 'min', max: 'max', mod: 'mod', pow: 'pow', step: 'step' };
    if (binMap[name]) {
      const [a, b] = this.compat(vals[0], vals[1], `use ${name} on`, span);
      return this.zip(a, b, (p, q) => o1(binMap[name], p, q));
    }
    switch (name) {
      case 'atan2': return { t: 'num', v: o1('atan2', N(0), N(1)) };
      case 'clamp': {
        const v = this.scalarish(vals[0], at(0));
        return this.mapv(v, (o) => o1('clamp', o, N(1), N(2)));
      }
      case 'mix': {
        // Textures mix as their color at this pixel: mix(in1, in2, x).
        const col = (v: Val, i: number): Val => (v.t === 'tex' ? { t: 'color', v: this.toColor(v, at(i)) } : v);
        const [a, b] = this.compat(col(vals[0], 0), col(vals[1], 1), 'mix', span);
        const amt = vals[2];
        if (amt.t === 'num') return this.zip(a, b, (p, q) => o1('mix', p, q, amt.v));
        return this.mixVec(a, b, this.scalarish(amt, at(2)), span);
      }
      case 'smoothstep': {
        const x = this.scalarish(vals[2], at(2));
        return this.mapv(x, (o) => o1('sstep', N(0), N(1), o));
      }
      case 'map': {
        const v = N(0), il = N(1), ih = N(2), ol = N(3), oh = N(4);
        const tt = o1('div', o1('sub', v, il), o1('sub', ih, il));
        return { t: 'num', v: o1('add', ol, o1('mul', tt, o1('sub', oh, ol))) };
      }
      case 'square': return { t: 'num', v: o1('square', N(0), N(1)) };
      case 'ramp': return { t: 'num', v: o1('fract', o1('div', this.tVar(), N(0))) };
      case 'time': return { t: 'num', v: o1('fract', o1('div', this.tVar(), o1('mul', N(0), C(65.536)))) };
      case 'pulse': {
        // Distance to the nearest whole number, then a smooth bump `width` wide.
        const d = o1('abs', o1('sub', o1('fract', o1('add', N(0), C(0.5))), C(0.5)));
        return { t: 'num', v: o1('sub', C(1), o1('sstep', C(0), o1('mul', N(1), C(0.5)), d)) };
      }
      case 'perlin': return { t: 'num', v: o1('perlin', N(0), N(1), N(2)) };
      case 'fbm': return { t: 'num', v: o1('fbm', N(0), N(1), N(2), N(3)) };
      case 'random': return { t: 'num', v: o1('mul', this.op('rand', [])[0], N(0)) };
      case 'hash': return { t: 'num', v: o1('hash', N(0), N(1)) };
      case 'rgb': return { t: 'color', v: [N(0), N(1), N(2)] };
      case 'hsv': return { t: 'color', v: this.op('hsv', [N(0), N(1), N(2)]) as O3 };
      case 'rainbow': return { t: 'color', v: this.op('hsv', [N(0), C(1), C(1)]) as O3 };
      case 'gray': { const g = N(0); return { t: 'color', v: [g, g, g] }; }
      case 'luma': return { t: 'num', v: this.lum(this.toColor(vals[0], at(0))) };
      case 'rgb2hsv': return { t: 'color', v: this.rgb2hsv(this.toColor(vals[0], at(0))) };
      case 'vec2': return vals.length === 1 ? { t: 'vec2', v: [N(0), N(0)] } : { t: 'vec2', v: [N(0), N(1)] };
      case 'length': { const v = this.scalarish(vals[0], at(0)); return { t: 'num', v: this.len(v.t === 'num' ? [v.v] : v.v) }; }
      case 'distance': {
        const [a, b] = this.compat(vals[0], vals[1], 'measure between', span);
        const d = this.zip(a, b, (p, q) => o1('sub', p, q));
        return { t: 'num', v: this.len(d.t === 'num' ? [d.v] : d.v) };
      }
      case 'dot': {
        const [a, b] = this.compat(vals[0], vals[1], 'dot', span);
        const d = this.zip(a, b, (p, q) => o1('mul', p, q));
        const ops = d.t === 'num' ? [d.v] : d.v;
        return { t: 'num', v: ops.reduce((acc, o) => o1('add', acc, o)) };
      }
      case 'normalize': {
        const v = this.scalarish(vals[0], at(0));
        const l = this.len(v.t === 'num' ? [v.v] : v.v);
        return this.mapv(v, (o) => o1('div', o, l));
      }
      case 'rotate2': {
        const p = this.vec2Of(vals[0], at(0));
        return { t: 'vec2', v: this.rot(p, N(1)) };
      }
      case 'band': this.flags |= FLAG.AUDIO; return { t: 'num', v: o1('band', N(0)) };
      // Hydra sources
      case 'osc': return this.osc(N(0), N(1), N(2));
      case 'noise': { const sc = this.snapOp(N(0)), off = this.snapOp(N(1)); return { t: 'tex', sample: (st) => { const g = o1('perlin', o1('mul', st[0], sc), o1('mul', st[1], sc), o1('mul', off, this.tVar())); return [g, g, g]; } }; }
      case 'voronoi': return this.voronoi(N(0), N(1), N(2));
      case 'shape': return this.shape(N(0), N(1), N(2));
      case 'gradient': { const sp = this.snapOp(N(0)); return { t: 'tex', sample: (st) => [st[0], st[1], o1('sin', o1('mul', this.tVar(), sp))] }; }
      case 'solid': { const c: O3 = [this.snapOp(N(0)), this.snapOp(N(1)), this.snapOp(N(2))]; return { t: 'tex', sample: () => c }; }
    }
    return this.err(`${name}() isn't available here`, nameSpan);
  }

  mixVec(a: Scalarish, b: Scalarish, amt: Scalarish, span: Span): Scalarish {
    if (amt.t !== 'num' && a.t !== 'num' && amt.t !== a.t) this.err('mix amount must be a number or the same shape as the values', span);
    const n = Math.max(a.t === 'num' ? 1 : a.v.length, b.t === 'num' ? 1 : b.v.length, amt.t === 'num' ? 1 : amt.v.length);
    const g = (x: Scalarish, i: number) => (x.t === 'num' ? x.v : x.v[i]);
    const ops = Array.from({ length: n }, (_, i) => this.o1('mix', g(a, i), g(b, i), g(amt, i)));
    return n === 1 ? { t: 'num', v: ops[0] } : n === 2 ? { t: 'vec2', v: [ops[0], ops[1]] } : { t: 'color', v: [ops[0], ops[1], ops[2]] };
  }

  tVar(): Operand { return R(this.builtinReg(16, 1)); }
  len(ops: Operand[]): Operand {
    if (ops.length === 1) return this.o1('abs', ops[0]);
    let s = this.o1('mul', ops[0], ops[0]);
    for (let i = 1; i < ops.length; i++) s = this.o1('add', s, this.o1('mul', ops[i], ops[i]));
    return this.o1('sqrt', s);
  }
  rot(p: O2, ang: Operand): O2 {
    const c = this.o1('cos', ang), s = this.o1('sin', ang);
    return [this.o1('sub', this.o1('mul', p[0], c), this.o1('mul', p[1], s)), this.o1('add', this.o1('mul', p[0], s), this.o1('mul', p[1], c))];
  }
  lum(c: O3): Operand {
    return this.o1('add', this.o1('add', this.o1('mul', c[0], C(0.2125)), this.o1('mul', c[1], C(0.7154))), this.o1('mul', c[2], C(0.0721)));
  }
  rgb2hsv(c: O3): O3 {
    const o = (op: string, ...a: Operand[]) => this.o1(op, ...a);
    const [r, g, b] = c;
    const mx = o('max', r, o('max', g, b)), mn = o('min', r, o('min', g, b));
    const d = o('sub', mx, mn);
    const e = C(1e-10);
    // Hue from whichever channel is largest.
    const hr = o('mod', o('div', o('sub', g, b), o('add', d, e)), C(6));
    const hg = o('add', o('div', o('sub', b, r), o('add', d, e)), C(2));
    const hb = o('add', o('div', o('sub', r, g), o('add', d, e)), C(4));
    const isR = o('eq', mx, r), isG = o('eq', mx, g);
    const h6 = o('sel', isR, hr, o('sel', isG, hg, hb));
    const h = o('fract', o('mul', h6, C(1 / 6)));
    const s = o('div', d, o('add', mx, e));
    return [h, s, mx];
  }
  paletteAt(t: Operand, cols: O3[]): O3 {
    const n = cols.length - 1;
    const tt = this.o1('mul', this.o1('clamp', t, C(0), C(1)), C(n));
    let out: O3 = cols[0];
    for (let i = 1; i <= n; i++) {
      const w = this.o1('clamp', this.o1('sub', tt, C(i - 1)), C(0), C(1));
      out = [0, 1, 2].map((k) => this.o1('mix', out[k], cols[i][k], w)) as O3;
    }
    return out;
  }

  // ── hydra ──────────────────────────────────────────────────
  osc(freq: Operand, sync: Operand, offset: Operand): Val {
    const [f, s, of] = [this.snapOp(freq), this.snapOp(sync), this.snapOp(offset)];
    return {
      t: 'tex', sample: (st) => {
        const o = (op: string, ...a: Operand[]) => this.o1(op, ...a);
        const base = o('add', st[0], o('mul', this.tVar(), s));
        const off = o('div', of, f);
        const ch = (x: Operand) => o('add', o('mul', o('sin', o('mul', x, f)), C(0.5)), C(0.5));
        return [ch(o('sub', base, off)), ch(base), ch(o('add', base, off))];
      },
    };
  }
  shape(sides: Operand, radius: Operand, smoothing: Operand): Val {
    const [n, r, sm] = [this.snapOp(sides), this.snapOp(radius), this.snapOp(smoothing)];
    return {
      t: 'tex', sample: (st) => {
        const o = (op: string, ...a: Operand[]) => this.o1(op, ...a);
        const x = o('sub', o('mul', st[0], C(2)), C(1)), y = o('sub', o('mul', st[1], C(2)), C(1));
        const a = o('add', o('atan2', x, y), C(3.1416));
        const seg = o('div', C(2 * 3.1416), n);
        const d = o('mul', o('cos', o('sub', o('mul', o('floor', o('add', C(0.5), o('div', a, seg))), seg), a)), this.len([x, y]));
        const v = o('sub', C(1), o('sstep', r, o('add', o('add', r, sm), C(0.0000001)), d));
        return [v, v, v];
      },
    };
  }
  voronoi(scale: Operand, speed: Operand, blending: Operand): Val {
    const [sc, sp, bl] = [this.snapOp(scale), this.snapOp(speed), this.snapOp(blending)];
    return {
      t: 'tex', sample: (st) => {
        const o = (op: string, ...a: Operand[]) => this.o1(op, ...a);
        const sx = o('mul', st[0], sc), sy = o('mul', st[1], sc);
        const ix = o('floor', sx), iy = o('floor', sy);
        const fx = o('sub', sx, ix), fy = o('sub', sy, iy);
        let best: Operand = C(10), mpx: Operand = C(0), mpy: Operand = C(0);
        const tsp = o('mul', this.tVar(), sp);
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
          const cx = o('add', ix, C(i)), cy = o('add', iy, C(j));
          const hx = o('hash', cx, cy), hy = o('hash', cy, o('add', cx, C(17)));
          const px = o('add', C(0.5), o('mul', C(0.5), o('sin', o('add', tsp, o('mul', C(6.2831), hx)))));
          const py = o('add', C(0.5), o('mul', C(0.5), o('sin', o('add', tsp, o('mul', C(6.2831), hy)))));
          const dx = o('sub', o('add', C(i), px), fx), dy = o('sub', o('add', C(j), py), fy);
          const d = this.len([dx, dy]);
          const closer = o('lt', d, best);
          best = o('sel', closer, d, best);
          mpx = o('sel', closer, px, mpx);
          mpy = o('sel', closer, py, mpy);
        }
        const c = o('add', o('mul', mpx, C(0.3)), o('mul', mpy, C(0.6)));
        const v = o('mul', c, o('sub', C(1), o('mul', bl, best)));
        return [v, v, v];
      },
    };
  }

  method(recv: Val, name: string, argExprs: Expr[], span: Span, nameSpan: Span): Val {
    if (recv.t === 'error') throw new Silent();
    if (recv.t === 'fn') this.err(`${recv.decl.name} is a function; to transform it, make it a texture first: tex(${recv.decl.name}).${name}(…)`, nameSpan);
    const doc = builtinDoc(name, 'method');
    if (!doc) {
      if (recv.t === 'tex') this.err(`Textures have no .${name}()` + this.suggestMethod(name), nameSpan);
      this.err(`${TYPE_NAME[recv.t]} has no .${name}()`, nameSpan);
    }
    if (recv.t !== 'tex' && recv.t !== 'color' && recv.t !== 'num') this.err(`.${name}() works on textures, not ${TYPE_NAME[recv.t]}`, nameSpan);
    const T = this.asTex(recv, span);
    const at = (i: number) => argExprs[i] ?? span;
    if (name === 'out') { if (argExprs.length) this.warn('.out() ignores its arguments here: there is one output', span); return T; }
    if (name === 'at') {
      const a = argExprs.map((x) => this.expr(x));
      if (a.length === 1 && a[0].t === 'vec2') return { t: 'color', v: T.sample(a[0].v) };
      if (a.length !== 2) this.err('.at(x, y) or .at(vec2) samples a texture at texture coordinates', span);
      return { t: 'color', v: T.sample([this.num(a[0], at(0)), this.num(a[1], at(1))]) };
    }
    if (name === 'gradmap') {
      if (argExprs.length < 2 || argExprs.length > 8) this.err('.gradmap(color1, color2, …) takes 2 to 8 colors', span);
      const cols = argExprs.map((x, i) => { const v = this.snap(this.expr(x)); return this.toColor(v, at(i)); });
      return { t: 'tex', sample: (st) => this.paletteAt(this.lum(T.sample(st)), cols) };
    }
    if (name === 'color' && argExprs.length === 1) {
      const c = this.expr(argExprs[0]);
      if (c.t === 'color') { const s = this.snap(c); return { t: 'tex', sample: (st) => { const x = T.sample(st); return [0, 1, 2].map((i) => this.o1('mul', x[i], s.v[i])) as O3; } }; }
    }
    // Arguments: the texture ones become textures, the rest numbers (snapshotted: they are
    // used later, whenever the texture is sampled).
    const max = doc.args!.length;
    const min = doc.minArgs ?? doc.args!.filter((a) => a.def === undefined).length;
    if (argExprs.length < min || argExprs.length > max) this.err(`${signature(doc)} takes ${min === max ? max : `${min} to ${max}`} argument${max === 1 ? '' : 's'}, not ${argExprs.length}`, span);
    const raw = argExprs.map((x) => this.expr(x));
    let tex2: Extract<Val, { t: 'tex' }> | null = null;
    const nums: Operand[] = [];
    doc.args!.forEach((a, i) => {
      if (a.type === 'tex') { tex2 = this.asTex(raw[i], at(i)); return; }
      if (i < raw.length) nums.push(this.snapOp(this.num(raw[i], at(i), `a number for ${a.name}`)));
      else nums.push(C(a.def!));
    });
    const o = (op: string, ...a: Operand[]) => this.o1(op, ...a);
    const geo = (f: (st: O2) => O2): Val => ({ t: 'tex', sample: (st) => T.sample(f(st)) });
    const col = (f: (c: O3, st: O2) => O3): Val => ({ t: 'tex', sample: (st) => f(T.sample(st), st) });
    const map3 = (c: O3, f: (x: Operand, i: number) => Operand) => c.map((x, i) => f(x, i)) as O3;
    const fr = (st: O2): O2 => [o('fract', st[0]), o('fract', st[1])];
    const t2 = tex2 as Extract<Val, { t: 'tex' }> | null;
    const blend2 = (f: (a: O3, b: O3) => O3): Val => ({ t: 'tex', sample: (st) => f(T.sample(st), t2!.sample(st)) });
    const mod = (f: (st: O2, c: O3) => O2): Val => ({ t: 'tex', sample: (st) => T.sample(f(st, t2!.sample(st))) });
    const [a0, a1, a2, a3, a4] = nums;
    const rotAround = (st: O2, ang: Operand): O2 => {
      const x = o('sub', st[0], C(0.5)), y = o('sub', st[1], C(0.5));
      const c = o('cos', ang), s = o('sin', ang);
      return [o('add', o('add', o('mul', x, c), o('mul', y, s)), C(0.5)), o('add', o('sub', o('mul', y, c), o('mul', x, s)), C(0.5))];
    };
    const kal = (st: O2, n: Operand, extra?: Operand): O2 => {
      const x = o('sub', st[0], C(0.5)), y = o('sub', st[1], C(0.5));
      let r = this.len([x, y]);
      let a = o('atan2', y, x);
      const seg = o('div', C(2 * 3.1416), n);
      a = o('mod', a, seg);
      a = o('abs', o('sub', a, o('div', seg, C(2))));
      if (extra) r = o('add', extra, r);
      return [o('mul', r, o('cos', a)), o('mul', r, o('sin', a))];
    };
    switch (name) {
      // geometry
      case 'rotate': return geo((st) => rotAround(st, o('add', a0, o('mul', a1, this.tVar()))));
      case 'scale': return geo((st) => [
        o('add', o('div', o('sub', st[0], a3), o('mul', a0, a1)), a3),
        o('add', o('div', o('sub', st[1], a4), o('mul', a0, a2)), a4)]);
      case 'pixelate': return geo((st) => [o('div', o('add', o('floor', o('mul', st[0], a0)), C(0.5)), a0), o('div', o('add', o('floor', o('mul', st[1], a1)), C(0.5)), a1)]);
      case 'repeat': return geo((st) => {
        let x = o('mul', st[0], a0), y = o('mul', st[1], a1);
        x = o('add', x, o('mul', o('step', C(1), o('mod', y, C(2))), a2));
        y = o('add', y, o('mul', o('step', C(1), o('mod', x, C(2))), a3));
        return fr([x, y]);
      });
      case 'repeatX': return geo((st) => {
        const x = o('mul', st[0], a0);
        const y = o('add', st[1], o('mul', o('step', C(1), o('mod', x, C(2))), a1));
        return fr([x, y]);
      });
      case 'repeatY': return geo((st) => {
        const y = o('mul', st[1], a0);
        const x = o('add', st[0], o('mul', o('step', C(1), o('mod', y, C(2))), a1));
        return fr([x, y]);
      });
      case 'kaleid': return geo((st) => kal(st, a0));
      case 'scroll': return geo((st) => fr([o('add', st[0], o('add', a0, o('mul', this.tVar(), a2))), o('add', st[1], o('add', a1, o('mul', this.tVar(), a3)))]));
      case 'scrollX': return geo((st) => fr([o('add', st[0], o('add', a0, o('mul', this.tVar(), a1))), st[1]]));
      case 'scrollY': return geo((st) => fr([st[0], o('add', st[1], o('add', a0, o('mul', this.tVar(), a1)))]));
      // color
      case 'posterize': return col((c) => map3(c, (x) => {
        const g = o('pow', o('max', x, C(0)), a1);
        const q = o('div', o('floor', o('mul', g, a0)), a0);
        return o('pow', q, o('div', C(1), a1));
      }));
      case 'shift': return col((c) => [o('fract', o('add', c[0], a0)), o('fract', o('add', c[1], a1)), o('fract', o('add', c[2], a2))]);
      case 'invert': return col((c) => map3(c, (x) => o('add', o('mul', o('sub', C(1), x), a0), o('mul', x, o('sub', C(1), a0)))));
      case 'contrast': return col((c) => map3(c, (x) => o('add', o('mul', o('sub', x, C(0.5)), a0), C(0.5))));
      case 'brightness': return col((c) => map3(c, (x) => o('add', x, a0)));
      case 'luma': return col((c) => {
        const tol = o('add', a1, C(0.0000001));
        const m = o('sstep', o('sub', a0, tol), o('add', a0, tol), this.lum(c));
        return map3(c, (x) => o('mul', x, m));
      });
      case 'thresh': return col((c) => {
        const tol = o('add', a1, C(0.0000001));
        const m = o('sstep', o('sub', a0, tol), o('add', a0, tol), this.lum(c));
        return [m, m, m];
      });
      case 'color': return col((c) => [o('mul', c[0], a0), o('mul', c[1], a1), o('mul', c[2], a2)]);
      case 'saturate': return col((c) => { const l = this.lum(c); return map3(c, (x) => o('mix', l, x, a0)); });
      case 'hue': return col((c) => { const h = this.rgb2hsv(c); return this.op('hsv', [o('add', h[0], a0), h[1], h[2]]) as O3; });
      case 'colorama': return col((c) => {
        const h = this.rgb2hsv(c);
        const rgb = this.op('hsv', [o('add', h[0], a0), o('add', h[1], a0), o('add', h[2], a0)]) as O3;
        return map3(rgb, (x) => o('fract', x));
      });
      case 'r': case 'g': case 'b': return col((c) => { const k = name === 'r' ? 0 : name === 'g' ? 1 : 2; const v = o('add', o('mul', c[k], a0), a1); return [v, v, v]; });
      // blend
      case 'add': return blend2((a, b) => map3(a, (x, i) => o('add', o('mul', o('add', x, b[i]), a0), o('mul', x, o('sub', C(1), a0)))));
      case 'sub': return blend2((a, b) => map3(a, (x, i) => o('add', o('mul', o('sub', x, b[i]), a0), o('mul', x, o('sub', C(1), a0)))));
      case 'mult': return blend2((a, b) => map3(a, (x, i) => o('add', o('mul', x, o('sub', C(1), a0)), o('mul', o('mul', x, b[i]), a0))));
      case 'blend': return blend2((a, b) => map3(a, (x, i) => o('mix', x, b[i], a0)));
      case 'diff': return blend2((a, b) => map3(a, (x, i) => o('abs', o('sub', x, b[i]))));
      case 'layer': return blend2((a, b) => { const al = o('clamp', o('max', b[0], o('max', b[1], b[2])), C(0), C(1)); return map3(a, (x, i) => o('mix', x, b[i], al)); });
      case 'mask': return blend2((a, b) => { const l = this.lum(b); return map3(a, (x) => o('mul', x, l)); });
      // modulate
      case 'modulate': return mod((st, c) => [o('add', st[0], o('mul', c[0], a0)), o('add', st[1], o('mul', c[1], a0))]);
      case 'modulateScale': return mod((st, c) => [
        o('add', o('div', o('sub', st[0], C(0.5)), o('add', a1, o('mul', a0, c[0]))), C(0.5)),
        o('add', o('div', o('sub', st[1], C(0.5)), o('add', a1, o('mul', a0, c[1]))), C(0.5))]);
      case 'modulateRotate': return mod((st, c) => rotAround(st, o('add', a1, o('mul', c[0], a0))));
      case 'modulatePixelate': return mod((st, c) => {
        const px = o('add', a1, o('mul', c[0], a0)), py = o('add', a1, o('mul', c[1], a0));
        return [o('div', o('add', o('floor', o('mul', st[0], px)), C(0.5)), px), o('div', o('add', o('floor', o('mul', st[1], py)), C(0.5)), py)];
      });
      case 'modulateKaleid': return mod((st, c) => kal(st, a0, c[0]));
      case 'modulateScrollX': return mod((st, c) => fr([o('add', st[0], o('add', o('mul', c[0], a0), o('mul', this.tVar(), a1))), st[1]]));
      case 'modulateScrollY': return mod((st, c) => fr([st[0], o('add', st[1], o('add', o('mul', c[0], a0), o('mul', this.tVar(), a1)))]));
      case 'modulateRepeat': return mod((st, c) => {
        let x = o('mul', st[0], a0), y = o('mul', st[1], a1);
        x = o('add', x, o('add', o('step', C(1), o('mod', y, C(2))), o('mul', c[0], a2)));
        y = o('add', y, o('add', o('step', C(1), o('mod', x, C(2))), o('mul', c[1], a3)));
        return fr([x, y]);
      });
      case 'modulateHue': return mod((st, c) => {
        const k = o('div', a0, o('max', R(this.builtinReg(18, 1)), R(this.builtinReg(19, 1))));
        return [o('add', st[0], o('mul', o('sub', c[1], c[0]), k)), o('add', st[1], o('mul', o('sub', c[2], c[1]), k))];
      });
    }
    return this.err(`.${name}() isn't available`, nameSpan);
  }
  suggestMethod(name: string): string {
    const ms = BUILTINS.filter((b) => b.kind === 'method').map((b) => b.name);
    const close = ms.filter((m) => editDistance(m.toLowerCase(), name.toLowerCase()) <= 2).slice(0, 3);
    return close.length ? `. Did you mean ${close.map((c) => `.${c}()`).join(' or ')}?` : '';
  }
}

export function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  }
  return d[a.length][b.length];
}
