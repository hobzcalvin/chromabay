// Intermediate representation for ChromaScript: flat register code in four sections, before
// register allocation. Opcode numbers and operand layouts mirror native/ScriptVM.h.

export type Level = 0 | 1 | 2; // 0 constant, 1 the same for every pixel, 2 changes per pixel

export type SectionName = 'init' | 'frame' | 'prep' | 'pixel';
export const SECTIONS: SectionName[] = ['init', 'frame', 'prep', 'pixel'];

let nextId = 1;
export class VReg {
  id = nextId++;
  /** Physical register once allocated (or fixed up front for builtins, params and `var`s). */
  phys = -1;
  constructor(
    public size: 1 | 3,
    public level: Level,
    /** Fixed registers live for the whole program: builtins, params, globals. */
    public fixed: false | 'builtin' | 'param' | 'global' = false,
    public mutable = false,
    public name?: string,
  ) {}
}

export type Operand = { c: number } | { r: VReg; off: number };
export const isConst = (o: Operand): o is { c: number } => 'c' in o;
export const C = (v: number): Operand => ({ c: Math.fround(v) });
export const R = (r: VReg, off = 0): Operand => ({ r, off });

export interface Instr {
  op: string;
  dst?: VReg;
  args: Operand[];
  imm?: number;        // SAMPLE source, array index
  label?: number;      // for 'label', 'jmp', 'jz', 'jnz'
}

export interface OpInfo {
  code: number;
  /** Operand bytes in VM order: 'd' dst, 'a' arg, 'i' immediate, 'p' padding, 'l' 16-bit jump. */
  layout: string;
  dst: 0 | 1 | 3;
  pure: boolean;       // no side effects and no hidden inputs: can be folded, shared, hoisted
}

const bin = (code: number): OpInfo => ({ code, layout: 'daa', dst: 1, pure: true });
const un = (code: number): OpInfo => ({ code, layout: 'da', dst: 1, pure: true });
const tri = (code: number): OpInfo => ({ code, layout: 'daaa', dst: 1, pure: true });

export const OPS: Record<string, OpInfo> = {
  mov: { code: 1, layout: 'da', dst: 1, pure: true },
  add: bin(2), sub: bin(3), mul: bin(4), div: bin(5), mod: bin(6), pow: bin(7), min: bin(8), max: bin(9),
  atan2: bin(10), step: bin(11), lt: bin(12), le: bin(13), eq: bin(14), ne: bin(15), and: bin(16), or: bin(17),
  hash: bin(18),
  neg: un(32), abs: un(33), floor: un(34), ceil: un(35), round: un(36), fract: un(37), sqrt: un(38), sin: un(39),
  cos: un(40), tan: un(41), asin: un(42), acos: un(43), atan: un(44), exp: un(45), log: un(46), sign: un(47),
  not: un(48), wave: un(49), tri: un(50), log2: un(52),
  band: { code: 53, layout: 'da', dst: 1, pure: true },      // the audio spectrum: the same for every pixel
  rand: { code: 54, layout: 'd', dst: 1, pure: false },
  sel: tri(64), mix: tri(65), clamp: tri(66), sstep: tri(67), perlin: tri(68),
  fbm: { code: 69, layout: 'daaaa', dst: 1, pure: true },
  hsv: { code: 70, layout: 'daaa', dst: 3, pure: true },
  sample: { code: 71, layout: 'diaa', dst: 3, pure: true },
  square: { code: 72, layout: 'daap', dst: 1, pure: true },
  fma: tri(73),
  aload: { code: 80, layout: 'dia', dst: 1, pure: false },
  astore: { code: 81, layout: 'iaa', dst: 0, pure: false },
  alen: { code: 82, layout: 'di', dst: 1, pure: false },
  jmp: { code: 96, layout: 'l', dst: 0, pure: false },
  jz: { code: 97, layout: 'al', dst: 0, pure: false },
  jnz: { code: 98, layout: 'al', dst: 0, pure: false },
  out: { code: 99, layout: 'aaa', dst: 0, pure: false },
  ret: { code: 100, layout: '', dst: 0, pure: false },
};

export function instrBytes(op: string): number {
  const info = OPS[op];
  if (!info) return 0; // label / loop markers
  let n = 1;
  for (const ch of info.layout) n += ch === 'l' ? 2 : 1;
  return n;
}

// Float32 arithmetic, as the device does it, so folded constants match what the VM computes.
const f = Math.fround;
const TAU = 6.28318531;

export function fold(op: string, a: number[]): number | number[] | null {
  const [x, y, z, w] = a;
  switch (op) {
    case 'mov': return x;
    case 'add': return f(x + y);
    case 'sub': return f(x - y);
    case 'mul': return f(x * y);
    case 'div': return y !== 0 ? f(x / y) : 0;
    case 'mod': return y !== 0 ? f(x - y * Math.floor(x / y)) : 0;
    case 'pow': { const v = Math.pow(x, y); return f(Number.isNaN(v) ? Math.pow(Math.abs(x), y) : v); }
    case 'min': return Math.min(x, y);
    case 'max': return Math.max(x, y);
    case 'atan2': return f(Math.atan2(x, y));
    case 'step': return y >= x ? 1 : 0;
    case 'lt': return x < y ? 1 : 0;
    case 'le': return x <= y ? 1 : 0;
    case 'eq': return x === y ? 1 : 0;
    case 'ne': return x !== y ? 1 : 0;
    case 'and': return x !== 0 && y !== 0 ? 1 : 0;
    case 'or': return x !== 0 || y !== 0 ? 1 : 0;
    case 'neg': return -x;
    case 'abs': return Math.abs(x);
    case 'floor': return Math.floor(x);
    case 'ceil': return Math.ceil(x);
    case 'round': return Math.floor(x + 0.5);
    case 'fract': return f(x - Math.floor(x));
    case 'sqrt': return x > 0 ? f(Math.sqrt(x)) : 0;
    case 'sin': return f(Math.sin(x));
    case 'cos': return f(Math.cos(x));
    case 'tan': return f(Math.tan(x));
    case 'asin': return f(Math.asin(Math.max(-1, Math.min(1, x))));
    case 'acos': return f(Math.acos(Math.max(-1, Math.min(1, x))));
    case 'atan': return f(Math.atan(x));
    case 'exp': return f(Math.exp(x));
    case 'log': return f(Math.log(Math.max(x, 1e-30)));
    case 'log2': return f(Math.log2(Math.max(x, 1e-30)));
    case 'sign': return x > 0 ? 1 : x < 0 ? -1 : 0;
    case 'not': return x === 0 ? 1 : 0;
    case 'wave': return f(0.5 + 0.5 * Math.sin(x * TAU));
    case 'tri': { const q = x - Math.floor(x); return f(1 - Math.abs(q * 2 - 1)); }
    case 'sel': return x !== 0 ? y : z;
    case 'mix': return f(x + (y - x) * z);
    case 'clamp': return x < y ? y : x > z ? z : x;
    case 'sstep': {
      let t = y !== x ? (z - x) / (y - x) : (z < x ? 0 : 1);
      t = Math.max(0, Math.min(1, t));
      return f(t * t * (3 - 2 * t));
    }
    case 'square': { const q = x - Math.floor(x); return q < y ? 1 : 0; }
    case 'fma': return f(x * y + z);
    case 'hsv': {
      const h = x - Math.floor(x), s = Math.max(0, Math.min(1, y)), v = z;
      return [1, 2 / 3, 1 / 3].map((k) => {
        let q = h + k; q -= Math.floor(q);
        const p = Math.abs(q * 6 - 3);
        const c = Math.max(0, Math.min(1, p - 1));
        return f(v * (1 + s * (c - 1)));
      });
    }
    default: return null; // perlin, fbm, hash, sample, ...: leave to the device
  }
  void w;
}
