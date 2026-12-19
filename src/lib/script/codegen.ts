// ChromaScript code generation: dead-code removal, register allocation and bytecode.
// The byte layout is documented in native/ScriptVM.h.
import { OPS, SECTIONS, isConst, instrBytes, type Instr, type Operand, type SectionName, VReg } from './ir';
import type { LowerResult } from './lower';

export class CodegenError extends Error {}

export interface CodeStats {
  bytes: number;
  registers: number;
  constants: number;
  /** Instructions in each section (what runs once, per frame, per render, per pixel). */
  instructions: Record<SectionName, number>;
}

const isReg = (o: Operand): o is { r: VReg; off: number } => !isConst(o);

/** Remove computations whose results are never used. */
function eliminateDeadCode(sections: Record<SectionName, Instr[]>) {
  for (;;) {
    const uses = new Map<VReg, number>();
    for (const s of SECTIONS) for (const ins of sections[s]) for (const a of ins.args) if (isReg(a)) uses.set(a.r, (uses.get(a.r) ?? 0) + 1);
    let removed = false;
    for (const s of SECTIONS) {
      sections[s] = sections[s].filter((ins) => {
        if (!ins.dst || ins.dst.fixed) return true;
        const info = OPS[ins.op];
        const removable = info && (info.pure || ins.op === 'rand' || ins.op === 'aload' || ins.op === 'alen');
        if (removable && !uses.get(ins.dst)) { removed = true; return false; }
        return true;
      });
    }
    if (!removed) return;
  }
}

/** Drop a jump straight to the label right after it, and the label-free tail after a ret. */
function tidy(list: Instr[]): Instr[] {
  const out: Instr[] = [];
  for (let i = 0; i < list.length; i++) {
    const ins = list[i];
    if (ins.op === 'jmp') {
      let j = i + 1;
      while (j < list.length && (list[j].op === 'label' || list[j].op === 'loopend' || list[j].op === 'loopstart') && list[j].label !== ins.label) j++;
      if (j < list.length && list[j].op === 'label' && list[j].label === ins.label) continue;
    }
    out.push(ins);
  }
  // A ret with nothing but labels after it is the end of the section anyway.
  for (let i = out.length - 1; i >= 0; i--) {
    const op = out[i].op;
    if (op === 'label' || op === 'loopstart' || op === 'loopend') continue;
    if (op === 'ret') out.splice(i, 1);
    break;
  }
  return out;
}

export function generate(lr: LowerResult): { bytes: Uint8Array; stats: CodeStats } {
  const sections = { ...lr.sections };
  eliminateDeadCode(sections);
  for (const s of SECTIONS) sections[s] = tidy(sections[s]);

  // ── which fixed registers are actually read ──
  const used = new Set<VReg>();
  for (const s of SECTIONS) for (const ins of sections[s]) {
    for (const a of ins.args) if (isReg(a)) used.add(a.r);
    if (ins.dst) used.add(ins.dst);
  }

  // ── fixed registers first: builtins, params, globals ──
  let next = 0;
  const builtinList: [number, number][] = [];
  for (const [id, r] of lr.builtins) if (used.has(r)) { r.phys = next++; builtinList.push([id, r.phys]); }
  const paramList: [number, number][] = [];
  for (const [slot, regs] of lr.paramRegs) {
    const r = regs[0];
    if (!used.has(r)) continue;
    r.phys = next; next += r.size;
    const idx = slot[0] === 'p' ? Number(slot.slice(1)) - 1 : 8 + Number(slot.slice(1)) - 1;
    paramList.push([idx, r.phys]);
  }
  for (const g of lr.globals) { g.phys = next++; }

  // ── constants ──
  const constReg = new Map<number, number>();
  const constList: [number, number][] = [];
  const f32 = new Float32Array(1);
  for (const s of SECTIONS) for (const ins of sections[s]) for (const a of ins.args) {
    if (isConst(a)) {
      f32[0] = a.c;
      const v = f32[0];
      const key = Object.is(v, -0) ? 0 : v;
      if (!constReg.has(key)) { constReg.set(key, next); constList.push([next, key]); next++; }
    }
  }
  if (next > 255) throw new CodegenError('This code uses too many values at once (constants, params and variables). Try simplifying it.');

  // ── live intervals over the program laid out section after section ──
  const secIndex: Record<SectionName, number> = { init: 0, frame: 1, prep: 2, pixel: 3 };
  const order: { ins: Instr; sec: number }[] = [];
  for (const s of SECTIONS) for (const ins of sections[s]) order.push({ ins, sec: secIndex[s] });
  const END = order.length;
  interface Interval { r: VReg; start: number; end: number; defSec: number; late: boolean }
  const iv = new Map<VReg, Interval>();
  const touch = (r: VReg, pos: number, sec: number, isDef: boolean) => {
    if (r.fixed) return;
    let it = iv.get(r);
    if (!it) { it = { r, start: pos, end: pos, defSec: isDef ? sec : -1, late: false }; iv.set(r, it); }
    if (isDef && it.defSec < 0) it.defSec = sec;
    it.end = Math.max(it.end, pos);
    if (!isDef && it.defSec >= 0 && sec > it.defSec) it.late = true;
  };
  const loops: [number, number][] = [];
  const open: number[] = [];
  order.forEach(({ ins, sec }, pos) => {
    for (const a of ins.args) if (isReg(a)) touch(a.r, pos, sec, false);
    if (ins.dst) touch(ins.dst, pos, sec, true);
    if (ins.op === 'loopstart') open.push(pos);
    if (ins.op === 'loopend') loops.push([open.pop()!, pos]);
  });
  for (const it of iv.values()) if (it.late) it.end = END; // computed in one section, read in a later (repeating) one
  for (let changed = true; changed;) {
    changed = false;
    for (const it of iv.values()) for (const [ls, le] of loops) {
      if (it.start < ls && it.end >= ls && it.end < le) { it.end = le; changed = true; }
    }
  }

  // ── linear scan ──
  const taken = new Uint8Array(256);
  for (let i = 0; i < next; i++) taken[i] = 1;
  taken[255] = 1; // keep the register count within a byte
  const sorted = [...iv.values()].sort((a, b) => a.start - b.start || a.end - b.end);
  const active: Interval[] = [];
  let maxReg = next - 1;
  for (const it of sorted) {
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k].end < it.start) {
        const r = active[k].r;
        for (let c = 0; c < r.size; c++) taken[r.phys + c] = 0;
        active.splice(k, 1);
      }
    }
    const size = it.r.size;
    let found = -1;
    for (let p = 0; p + size <= 255; p++) {
      let ok = true;
      for (let c = 0; c < size; c++) if (taken[p + c]) { ok = false; break; }
      if (ok) { found = p; break; }
    }
    if (found < 0) throw new CodegenError('This code needs more than 255 registers at once. Try splitting a long expression or reusing variables.');
    it.r.phys = found;
    for (let c = 0; c < size; c++) taken[found + c] = 1;
    maxReg = Math.max(maxReg, found + size - 1);
    active.push(it);
  }

  // ── emit ──
  const regOf = (o: Operand): number => {
    if (isConst(o)) {
      f32[0] = o.c;
      const key = Object.is(f32[0], -0) ? 0 : f32[0];
      return constReg.get(key)!;
    }
    if (o.r.phys < 0) throw new CodegenError('internal: unallocated register');
    return o.r.phys + o.off;
  };
  const code: number[][] = [];
  const counts = { init: 0, frame: 0, prep: 0, pixel: 0 } as Record<SectionName, number>;
  for (const s of SECTIONS) {
    const list = sections[s];
    const labelAt = new Map<number, number>();
    let pc = 0;
    for (const ins of list) {
      if (ins.op === 'label') labelAt.set(ins.label!, pc);
      pc += instrBytes(ins.op);
    }
    const bytes: number[] = [];
    for (const ins of list) {
      const info = OPS[ins.op];
      if (!info) continue;
      counts[s]++;
      bytes.push(info.code);
      const endPc = bytes.length + instrBytes(ins.op) - 1;
      let ai = 0;
      for (const ch of info.layout) {
        if (ch === 'd') bytes.push(ins.dst!.phys + 0);
        else if (ch === 'a') bytes.push(regOf(ins.args[ai++]));
        else if (ch === 'i') bytes.push(ins.imm!);
        else if (ch === 'p') bytes.push(0);
        else if (ch === 'l') {
          const target = labelAt.get(ins.label!);
          if (target === undefined) throw new CodegenError('internal: missing label');
          const rel = target - endPc;
          if (rel < -32768 || rel > 32767) throw new CodegenError('This code is too long to jump across');
          bytes.push(rel & 255, (rel >> 8) & 255);
        }
      }
    }
    bytes.push(0); // OP_END
    counts[s] += 0;
    if (bytes.length > 65535) throw new CodegenError('This code is too long');
    code.push(bytes);
  }

  const out: number[] = [0xc5, 1, lr.flags & 255, maxReg + 1];
  const u16 = (v: number) => out.push(v & 255, (v >> 8) & 255);
  out.push(constList.length);
  const dv = new DataView(new ArrayBuffer(4));
  for (const [reg, val] of constList) {
    out.push(reg);
    dv.setFloat32(0, val, true);
    out.push(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  }
  if (constList.length > 255 || builtinList.length > 255) throw new CodegenError('Too many constants');
  out.push(builtinList.length);
  for (const [id, reg] of builtinList) out.push(id, reg);
  out.push(paramList.length);
  for (const [slot, reg] of paramList) out.push(slot, reg);
  out.push(lr.arrays.length);
  for (const n of lr.arrays) u16(n);
  for (const c of code) u16(c.length);
  for (const c of code) out.push(...c);
  return {
    bytes: Uint8Array.from(out),
    stats: { bytes: out.length, registers: maxReg + 1, constants: constList.length, instructions: counts },
  };
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
export function fromBase64(b64: string): Uint8Array {
  const s = atob(b64);
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

/** Human-readable listing of bytecode (the editor's "Bytecode" view, and debugging). */
export function disassemble(bytes: Uint8Array): string {
  const byCode = new Map<number, [string, (typeof OPS)[string]]>();
  for (const [name, info] of Object.entries(OPS)) byCode.set(info.code, [name, info]);
  const lines: string[] = [];
  let k = 0;
  const u8 = () => bytes[k++];
  const u16 = () => { const v = bytes[k] | (bytes[k + 1] << 8); k += 2; return v; };
  if (u8() !== 0xc5) return 'not ChromaScript bytecode';
  const ver = u8(), flags = u8(), nregs = u8();
  lines.push(`; version ${ver}, flags ${flags}, ${nregs} registers`);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nc = u8();
  const consts: string[] = [];
  for (let i = 0; i < nc; i++) { const r = u8(); const v = dv.getFloat32(k, true); k += 4; consts.push(`r${r}=${+v.toPrecision(6)}`); }
  if (nc) lines.push(`; constants ${consts.join(' ')}`);
  const nb = u8();
  const bl: string[] = [];
  for (let i = 0; i < nb; i++) { const id = u8(), r = u8(); bl.push(`r${r}=#${id}`); }
  if (nb) lines.push(`; inputs ${bl.join(' ')}`);
  const np = u8();
  const pl: string[] = [];
  for (let i = 0; i < np; i++) { const s = u8(), r = u8(); pl.push(`r${r}=${s < 8 ? 'p' + (s + 1) : 'c' + (s - 7)}`); }
  if (np) lines.push(`; params ${pl.join(' ')}`);
  const na = u8();
  const sizeName: Record<number, string> = { 0xffff: 'count', 0xfffe: 'width', 0xfffd: 'height' };
  for (let i = 0; i < na; i++) { const n = u16(); lines.push(`; array ${i}: ${sizeName[n] ?? n}`); }
  const lens = [u16(), u16(), u16(), u16()];
  const names = ['init', 'frame', 'prep', 'pixel'];
  for (let s = 0; s < 4; s++) {
    lines.push(`${names[s]}:`);
    const start = k, end = k + lens[s];
    while (k < end) {
      const at = k - start;
      const code = u8();
      const op = byCode.get(code);
      if (!op) { lines.push(`  ${String(at).padStart(4)}  ${code === 0 ? 'end' : '??' + code}`); continue; }
      const parts: string[] = [];
      for (const ch of op[1].layout) {
        if (ch === 'd' || ch === 'a') parts.push(`r${u8()}`);
        else if (ch === 'i') parts.push(`#${u8()}`);
        else if (ch === 'p') u8();
        else if (ch === 'l') { const rel = (u16() << 16) >> 16; parts.push(`→${k - start + rel}`); }
      }
      lines.push(`  ${String(at).padStart(4)}  ${op[0]} ${parts.join(', ')}`);
    }
  }
  return lines.join('\n');
}
