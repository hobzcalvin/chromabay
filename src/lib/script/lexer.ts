// ChromaScript lexer. Newlines end statements, except inside brackets, after an operator or
// comma, or before a line that starts with `.` (so hydra-style chains can span lines).

export type TokKind =
  | 'num' | 'color' | 'str' | 'ident' | 'kw' | 'op' | 'nl' | 'eof';

export interface Token {
  kind: TokKind;
  value: string;
  num?: number;
  from: number;
  to: number;
}

export const KEYWORDS = new Set([
  'param', 'var', 'let', 'fn', 'frame', 'pixel', 'if', 'else', 'for', 'in', 'while',
  'return', 'break', 'continue', 'true', 'false', 'and', 'or', 'not', 'choice',
]);

const OPS = [
  '**=', '..', '**', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=',
  '+', '-', '*', '/', '%', '<', '>', '=', '!', '?', ':', '.', ',', '(', ')', '{', '}', '[', ']', ';',
];

// Tokens after which a newline does NOT end the statement.
const CONTINUES = new Set(['+', '-', '*', '/', '%', '**', '==', '!=', '<', '<=', '>', '>=', '&&', '||',
  '=', '+=', '-=', '*=', '/=', '%=', '**=', '?', ':', ',', '.', '..', '!', 'and', 'or', 'not']);

export class LexError extends Error {
  constructor(message: string, public from: number, public to: number) { super(message); }
}

export function lex(src: string): { tokens: Token[]; errors: LexError[] } {
  const raw: Token[] = [];
  const errors: LexError[] = [];
  let i = 0;
  const n = src.length;
  const isIdStart = (c: string) => /[A-Za-z_]/.test(c);
  const isId = (c: string) => /[A-Za-z0-9_]/.test(c);
  const isDigit = (c: string) => c >= '0' && c <= '9';

  while (i < n) {
    const c = src[i];
    if (c === '\n') { raw.push({ kind: 'nl', value: '\n', from: i, to: i + 1 }); i++; continue; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; continue; }
    if (c === '/' && src[i + 1] === '/') { while (i < n && src[i] !== '\n') i++; continue; }
    if (c === '/' && src[i + 1] === '*') {
      const start = i;
      const end = src.indexOf('*/', i + 2);
      if (end < 0) { errors.push(new LexError('Unclosed comment', start, n)); i = n; continue; }
      // Keep line structure: a multi-line comment acts like a newline.
      if (src.slice(i, end).includes('\n')) raw.push({ kind: 'nl', value: '\n', from: start, to: end + 2 });
      i = end + 2;
      continue;
    }
    if (isDigit(c) || (c === '.' && isDigit(src[i + 1] ?? '') && src[i - 1] !== '.')) {
      const start = i;
      if (c === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
        i += 2;
        while (i < n && /[0-9a-fA-F]/.test(src[i])) i++;
        const v = parseInt(src.slice(start + 2, i), 16);
        raw.push({ kind: 'num', value: src.slice(start, i), num: v, from: start, to: i });
        continue;
      }
      while (i < n && isDigit(src[i])) i++;
      if (src[i] === '.' && src[i + 1] !== '.') { i++; while (i < n && isDigit(src[i])) i++; }
      if ((src[i] === 'e' || src[i] === 'E') && (isDigit(src[i + 1] ?? '') || ((src[i + 1] === '-' || src[i + 1] === '+') && isDigit(src[i + 2] ?? '')))) {
        i += 2;
        while (i < n && isDigit(src[i])) i++;
      }
      const text = src.slice(start, i);
      raw.push({ kind: 'num', value: text, num: parseFloat(text), from: start, to: i });
      if (i < n && isIdStart(src[i])) {
        const s2 = i; while (i < n && isId(src[i])) i++;
        errors.push(new LexError(`Unexpected '${src.slice(s2, i)}' after a number`, s2, i));
      }
      continue;
    }
    if (c === '#') {
      const start = i; i++;
      while (i < n && /[0-9a-fA-F]/.test(src[i])) i++;
      const hex = src.slice(start + 1, i);
      if (hex.length !== 3 && hex.length !== 6) {
        errors.push(new LexError('A color is # and 3 or 6 hex digits, like #f80 or #ff8800', start, Math.max(i, start + 1)));
        continue;
      }
      raw.push({ kind: 'color', value: src.slice(start, i), from: start, to: i });
      continue;
    }
    if (c === '"' || c === "'") {
      const start = i; i++;
      let s = '';
      while (i < n && src[i] !== c && src[i] !== '\n') {
        if (src[i] === '\\' && i + 1 < n) { s += src[i + 1]; i += 2; } else s += src[i++];
      }
      if (src[i] !== c) { errors.push(new LexError('Unclosed string', start, i)); continue; }
      i++;
      raw.push({ kind: 'str', value: s, from: start, to: i });
      continue;
    }
    if (isIdStart(c)) {
      const start = i;
      while (i < n && isId(src[i])) i++;
      const w = src.slice(start, i);
      raw.push({ kind: KEYWORDS.has(w) ? 'kw' : 'ident', value: w, from: start, to: i });
      continue;
    }
    const op = OPS.find((o) => src.startsWith(o, i));
    if (op) { raw.push({ kind: 'op', value: op, from: i, to: i + op.length }); i += op.length; continue; }
    errors.push(new LexError(`Unexpected character '${c}'`, i, i + 1));
    i++;
  }

  // Decide which newlines end statements.
  const out: Token[] = [];
  let depth = 0; // ( and [ nesting; { } blocks keep their newlines
  const stack: string[] = [];
  for (let k = 0; k < raw.length; k++) {
    const t = raw[k];
    if (t.kind === 'op') {
      if (t.value === '(' || t.value === '[' || t.value === '{') stack.push(t.value);
      else if (t.value === ')' || t.value === ']' || t.value === '}') stack.pop();
      depth = stack.length > 0 && stack[stack.length - 1] !== '{' ? 1 : 0;
    }
    if (t.kind === 'nl') {
      if (depth > 0) continue;
      const prev = out[out.length - 1];
      if (!prev || prev.kind === 'nl') continue;
      if ((prev.kind === 'op' || prev.kind === 'kw') && CONTINUES.has(prev.value)) continue;
      // Next real token starts with '.' → a chained call continues this statement.
      let j = k + 1;
      while (j < raw.length && raw[j].kind === 'nl') j++;
      if (j < raw.length && raw[j].kind === 'op' && raw[j].value === '.') continue;
      out.push(t);
      continue;
    }
    out.push(t);
  }
  out.push({ kind: 'eof', value: '', from: n, to: n });
  return { tokens: out, errors };
}
