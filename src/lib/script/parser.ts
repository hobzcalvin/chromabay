// ChromaScript parser: tokens → AST, recovering at statement boundaries so the editor can show
// every syntax error at once.
import { lex, type Token } from './lexer';

export interface Span { from: number; to: number }

export type Expr =
  | ({ k: 'num'; v: number } & Span)
  | ({ k: 'color'; hex: string } & Span)
  | ({ k: 'str'; v: string } & Span)
  | ({ k: 'bool'; v: boolean } & Span)
  | ({ k: 'name'; name: string } & Span)
  | ({ k: 'unary'; op: string; e: Expr } & Span)
  | ({ k: 'binary'; op: string; a: Expr; b: Expr } & Span)
  | ({ k: 'ternary'; c: Expr; a: Expr; b: Expr } & Span)
  | ({ k: 'call'; callee: Expr; args: Expr[]; argsSpan: Span } & Span)
  | ({ k: 'member'; e: Expr; name: string; nameSpan: Span } & Span)
  | ({ k: 'index'; e: Expr; i: Expr } & Span)
  | ({ k: 'list'; items: Expr[] } & Span);

export type Stmt =
  | ({ k: 'let'; name: string; nameSpan: Span; e: Expr } & Span)
  | ({ k: 'assign'; op: string; target: Expr; e: Expr } & Span)
  | ({ k: 'if'; c: Expr; then: Stmt[]; else?: Stmt[] } & Span)
  | ({ k: 'for'; v: string; vSpan: Span; lo: Expr; hi: Expr; body: Stmt[] } & Span)
  | ({ k: 'while'; c: Expr; body: Stmt[] } & Span)
  | ({ k: 'return'; e?: Expr } & Span)
  | ({ k: 'break' } & Span)
  | ({ k: 'continue' } & Span)
  | ({ k: 'block'; body: Stmt[] } & Span)
  | ({ k: 'expr'; e: Expr } & Span);

export type ParamDefault =
  | { kind: 'slider'; value: number }
  | { kind: 'toggle'; value: boolean }
  | { kind: 'color'; hex: string }
  | { kind: 'choice'; options: string[]; value?: string; valueSpan?: Span };

/** Where a param declaration's parts sit in the source, so the app can rewrite them. */
export interface ParamEdit {
  /** The default value's text (number with its sign, true/false, #color, or a choice's "Option"). */
  value: Span | null;
  /** Old-style `choice(...)` with no default written: where to insert `"Option" in `. */
  choiceAt?: number;
  /** The `private` modifier in front of `param`, if present. */
  private?: Span;
  /** Where the `param` keyword starts (where `private ` is inserted). */
  start: number;
  /** End of the declaration. */
  end: number;
}

export type Top =
  | ({ k: 'param'; name: string; nameSpan: Span; def: ParamDefault; lo?: number; hi?: number; label?: string; private: boolean; edit: ParamEdit } & Span)
  | ({ k: 'name'; value: string; valueSpan: Span } & Span)
  | ({ k: 'var'; name: string; nameSpan: Span; e: Expr } & Span)
  | ({ k: 'fn'; name: string; nameSpan: Span; params: { name: string; span: Span }[]; body: Stmt[]; doc?: string } & Span)
  | ({ k: 'frame'; body: Stmt[] } & Span)
  | ({ k: 'pixel'; body: Stmt[] } & Span)
  | Stmt;

export interface Diagnostic { from: number; to: number; severity: 'error' | 'warning' | 'info'; message: string }

class ParseError extends Error {
  constructor(message: string, public from: number, public to: number) { super(message); }
}

export function parse(src: string): { program: Top[]; diagnostics: Diagnostic[] } {
  const { tokens, errors } = lex(src);
  const diagnostics: Diagnostic[] = errors.map((e) => ({ from: e.from, to: e.to, severity: 'error', message: e.message }));
  let p = 0;
  const peek = (o = 0): Token => tokens[Math.min(p + o, tokens.length - 1)];
  const next = (): Token => tokens[Math.min(p++, tokens.length - 1)];
  const is = (value: string, t = peek()) => (t.kind === 'op' || t.kind === 'kw') && t.value === value;
  const describe = (t: Token) => t.kind === 'eof' ? 'the end of the code' : t.kind === 'nl' ? 'the end of the line' : `'${t.value}'`;
  const fail = (msg: string, t = peek()): never => { throw new ParseError(msg, t.from, Math.max(t.to, t.from + 1)); };
  const expect = (value: string, what?: string): Token => {
    if (is(value)) return next();
    return fail(`Expected ${what ?? `'${value}'`} but found ${describe(peek())}`);
  };
  const ident = (what = 'a name'): Token => {
    const t = peek();
    if (t.kind === 'ident') return next();
    if (t.kind === 'kw') fail(`'${t.value}' is a keyword and can't be used as ${what}`);
    return fail(`Expected ${what} but found ${describe(t)}`);
  };
  const skipNl = () => { while (peek().kind === 'nl' || is(';')) p++; };
  const endStmt = () => {
    const t = peek();
    if (t.kind === 'nl' || is(';')) { p++; return; }
    if (t.kind === 'eof' || is('}')) return;
    fail(`Expected the end of the statement but found ${describe(t)}`);
  };

  // ── expressions ─────────────────────────────────────────────
  function expr(): Expr { return ternary(); }
  function ternary(): Expr {
    const c = orExpr();
    if (is('?')) {
      next();
      const a = ternary();
      expect(':', "':' (the else part of ?:)");
      const b = ternary();
      return { k: 'ternary', c, a, b, from: c.from, to: b.to };
    }
    return c;
  }
  function binLevel(ops: string[], sub: () => Expr, norm: Record<string, string> = {}): () => Expr {
    return () => {
      let a = sub();
      while (ops.some((o) => is(o))) {
        const t = next();
        const b = sub();
        a = { k: 'binary', op: norm[t.value] ?? t.value, a, b, from: a.from, to: b.to };
      }
      return a;
    };
  }
  function power(): Expr {
    const a = unary();
    if (is('**')) { next(); const b = power(); return { k: 'binary', op: '**', a, b, from: a.from, to: b.to }; }
    return a;
  }
  function unary(): Expr {
    if (is('-') || is('!') || is('not') || is('+')) {
      const t = next();
      const e = unary();
      if (t.value === '+') return e;
      return { k: 'unary', op: t.value === 'not' ? '!' : t.value, e, from: t.from, to: e.to };
    }
    return postfix();
  }
  const mul = binLevel(['*', '/', '%'], power);
  const add = binLevel(['+', '-'], mul);
  const cmp = binLevel(['<', '<=', '>', '>='], add);
  const eq = binLevel(['==', '!='], cmp);
  const andExpr = binLevel(['&&', 'and'], eq, { and: '&&' });
  const orExpr = binLevel(['||', 'or'], andExpr, { or: '||' });

  function postfix(): Expr {
    let e = primary();
    for (;;) {
      if (is('(')) {
        const open = next();
        const args: Expr[] = [];
        if (!is(')')) {
          for (;;) { args.push(expr()); if (is(',')) { next(); continue; } break; }
        }
        const close = expect(')', "')' or ','");
        e = { k: 'call', callee: e, args, argsSpan: { from: open.from, to: close.to }, from: e.from, to: close.to };
      } else if (is('.')) {
        next();
        const t = peek();
        if (t.kind !== 'ident' && t.kind !== 'kw') fail(`Expected a name after '.' but found ${describe(t)}`);
        next();
        e = { k: 'member', e, name: t.value, nameSpan: { from: t.from, to: t.to }, from: e.from, to: t.to };
      } else if (is('[')) {
        next();
        const i = expr();
        const close = expect(']');
        e = { k: 'index', e, i, from: e.from, to: close.to };
      } else return e;
    }
  }
  function primary(): Expr {
    const t = peek();
    if (t.kind === 'num') { next(); return { k: 'num', v: t.num!, from: t.from, to: t.to }; }
    if (t.kind === 'color') { next(); return { k: 'color', hex: t.value, from: t.from, to: t.to }; }
    if (t.kind === 'str') { next(); return { k: 'str', v: t.value, from: t.from, to: t.to }; }
    if (is('true') || is('false')) { next(); return { k: 'bool', v: t.value === 'true', from: t.from, to: t.to }; }
    if (t.kind === 'ident' || is('choice')) { next(); return { k: 'name', name: t.value, from: t.from, to: t.to }; }
    if (is('(')) {
      next();
      const e = expr();
      expect(')');
      return e;
    }
    if (is('[')) {
      const open = next();
      const items: Expr[] = [];
      if (!is(']')) for (;;) { items.push(expr()); if (is(',')) { next(); if (is(']')) break; continue; } break; }
      const close = expect(']', "']' or ','");
      return { k: 'list', items, from: open.from, to: close.to };
    }
    if (t.kind === 'kw') fail(`'${t.value}' can't start an expression here`);
    return fail(`Expected a value but found ${describe(t)}`);
  }

  // ── statements ──────────────────────────────────────────────
  function block(): Stmt[] {
    expect('{', "'{'");
    const body: Stmt[] = [];
    for (;;) {
      skipNl();
      if (is('}')) { next(); return body; }
      if (peek().kind === 'eof') fail("Missing '}' to close this block");
      const s = guarded(stmt);
      if (s) body.push(s);
    }
  }
  function stmt(): Stmt {
    const t = peek();
    if (is('let')) {
      next();
      const name = ident('a variable name');
      expect('=', "'=' and a value (let name = value)");
      const e = expr();
      endStmt();
      return { k: 'let', name: name.value, nameSpan: { from: name.from, to: name.to }, e, from: t.from, to: e.to };
    }
    if (is('if')) return ifStmt();
    if (is('for')) {
      next();
      const v = ident('a loop variable');
      expect('in', "'in' (for i in 0..10)");
      const lo = expr();
      expect('..', "'..' (for i in 0..10)");
      const hi = expr();
      const body = block();
      endStmt();
      return { k: 'for', v: v.value, vSpan: { from: v.from, to: v.to }, lo, hi, body, from: t.from, to: hi.to };
    }
    if (is('while')) {
      next();
      const c = expr();
      const body = block();
      endStmt();
      return { k: 'while', c, body, from: t.from, to: c.to };
    }
    if (is('return')) {
      next();
      let e: Expr | undefined;
      if (peek().kind !== 'nl' && !is(';') && !is('}') && peek().kind !== 'eof') e = expr();
      endStmt();
      return { k: 'return', e, from: t.from, to: e ? e.to : t.to };
    }
    if (is('break') || is('continue')) { next(); endStmt(); return { k: t.value as 'break', from: t.from, to: t.to }; }
    if (is('{')) { const body = block(); endStmt(); return { k: 'block', body, from: t.from, to: t.to }; }
    if (is('var') || is('param') || is('fn') || is('frame') || is('pixel')) {
      fail(`'${t.value}' only works at the top level, not inside a block`);
    }
    const e = expr();
    for (const op of ['=', '+=', '-=', '*=', '/=', '%=', '**=']) {
      if (is(op)) {
        if (e.k !== 'name' && e.k !== 'index' && e.k !== 'member') fail("Can't assign to this; assign to a variable, an array element or a component like c.r", { ...t, to: e.to } as Token);
        next();
        const v = expr();
        endStmt();
        return { k: 'assign', op, target: e, e: v, from: e.from, to: v.to };
      }
    }
    endStmt();
    return { k: 'expr', e, from: e.from, to: e.to };
  }
  function ifStmt(): Stmt {
    const t = next();
    const c = expr();
    const then = block();
    let els: Stmt[] | undefined;
    // `else` may start the next line.
    let q = p; while (tokens[q]?.kind === 'nl') q++;
    if (tokens[q] && is('else', tokens[q])) {
      p = q + 1;
      if (is('if')) els = [ifStmt()];
      else { els = block(); endStmt(); }
    } else endStmt();
    return { k: 'if', c, then, else: els, from: t.from, to: c.to };
  }

  function paramDecl(priv?: Span): Top {
    const t = next();
    const name = ident('a parameter name');
    expect('=', "'=' and a default value (param speed = 0.5)");
    let def: ParamDefault;
    const d = peek();
    let value: Span | null = { from: d.from, to: d.to };
    let choiceAt: number | undefined;
    const choiceList = (): string[] => {
      const at = peek();
      next();
      expect('(');
      const options: string[] = [];
      for (;;) {
        const s = peek();
        if (s.kind !== 'str') fail('Choices are written as strings: choice("Slow", "Fast")');
        options.push(next().value);
        if (is(',')) { next(); continue; }
        break;
      }
      expect(')', "')' or ','");
      if (options.length < 2) fail('A choice needs at least two options', at);
      return options;
    };
    if (d.kind === 'num' || (is('-') && peek(1).kind === 'num')) {
      let sign = 1;
      if (is('-')) { next(); sign = -1; }
      const n = next();
      value = { from: d.from, to: n.to };
      def = { kind: 'slider', value: sign * n.num! };
    } else if (is('true') || is('false')) {
      def = { kind: 'toggle', value: next().value === 'true' };
    } else if (d.kind === 'color') {
      def = { kind: 'color', hex: next().value };
    } else if (is('choice')) {
      // choice("A", "B"): defaults to the first option
      value = null;
      choiceAt = d.from;
      def = { kind: 'choice', options: choiceList() };
    } else if (d.kind === 'str') {
      // "B" in choice("A", "B")
      next();
      if (!is('in') || !is('choice', peek(1))) fail('A text default picks from a choice: param style = "B" in choice("A", "B")');
      next();
      def = { kind: 'choice', options: choiceList(), value: d.value, valueSpan: { from: d.from, to: d.to } };
    } else {
      return fail('A param default is a number (slider), true/false (toggle), a #color, or "B" in choice("A", "B")');
    }
    let lo: number | undefined, hi: number | undefined, label: string | undefined;
    const num = (): number => {
      let sign = 1;
      if (is('-')) { next(); sign = -1; }
      const n = peek();
      if (n.kind !== 'num') fail('The range of a slider is two plain numbers, like in 0..10');
      next();
      return sign * n.num!;
    };
    if (is('in')) {
      if (def.kind !== 'slider') fail("Only a number slider has a range ('in lo..hi')");
      next();
      lo = num();
      expect('..', "'..' (in 0..10)");
      hi = num();
    }
    if (peek().kind === 'str') label = next().value;
    const m = peek();
    if (m.kind === 'ident' && m.value === 'private') fail('Write private in front: private param ' + name.value + ' = …');
    const end = tokens[p - 1].to;
    endStmt();
    return {
      k: 'param', name: name.value, nameSpan: { from: name.from, to: name.to }, def, lo, hi, label,
      private: !!priv, edit: { value, choiceAt, private: priv, start: t.from, end }, from: priv?.from ?? t.from, to: end,
    };
  }

  function top(): Top {
    const t = peek();
    if (is('param')) return paramDecl();
    // `private param …`: a param kept off the Interact page (`private` is only special here).
    if (t.kind === 'ident' && t.value === 'private' && is('param', peek(1))) {
      next();
      return paramDecl({ from: t.from, to: t.to });
    }
    // `name "Lava lamp"`: what the node is called (`name` is only special before a string).
    if (t.kind === 'ident' && t.value === 'name' && peek(1).kind === 'str') {
      next();
      const v = next();
      endStmt();
      return { k: 'name', value: v.value, valueSpan: { from: v.from, to: v.to }, from: t.from, to: v.to };
    }
    if (is('var')) {
      next();
      const name = ident('a variable name');
      expect('=', "'=' and a starting value (var count = 0)");
      const e = expr();
      endStmt();
      return { k: 'var', name: name.value, nameSpan: { from: name.from, to: name.to }, e, from: t.from, to: e.to };
    }
    if (is('fn')) {
      next();
      const name = ident('a function name');
      expect('(');
      const params: { name: string; span: Span }[] = [];
      if (!is(')')) for (;;) {
        const a = ident('a parameter name');
        params.push({ name: a.value, span: { from: a.from, to: a.to } });
        if (is(',')) { next(); continue; }
        break;
      }
      expect(')', "')' or ','");
      const body = block();
      endStmt();
      // A comment right above the function documents it (shown on hover).
      const before = src.slice(0, t.from).split('\n');
      before.pop();
      const docLines: string[] = [];
      for (let k = before.length - 1; k >= 0; k--) {
        const m = /^\s*\/\/\s?(.*)$/.exec(before[k]);
        if (!m) break;
        docLines.unshift(m[1]);
      }
      return { k: 'fn', name: name.value, nameSpan: { from: name.from, to: name.to }, params, body, doc: docLines.join('\n') || undefined, from: t.from, to: name.to };
    }
    if (is('frame') || is('pixel')) {
      next();
      const body = block();
      endStmt();
      return { k: t.value as 'frame', body, from: t.from, to: t.to };
    }
    return stmt();
  }

  function guarded<T>(f: () => T): T | null {
    const start = p;
    try {
      return f();
    } catch (e) {
      if (!(e instanceof ParseError)) throw e;
      diagnostics.push({ from: e.from, to: e.to, severity: 'error', message: e.message });
      // Recover: skip to the end of this line (or a closing brace), keeping brace balance.
      if (p === start) p++;
      let depth = 0;
      while (peek().kind !== 'eof') {
        const t = peek();
        if (is('{')) depth++;
        if (is('}')) { if (depth === 0) break; depth--; }
        if (t.kind === 'nl' && depth === 0) { p++; break; }
        p++;
      }
      return null;
    }
  }

  const program: Top[] = [];
  for (;;) {
    skipNl();
    if (peek().kind === 'eof') break;
    if (is('}')) { const t = next(); diagnostics.push({ from: t.from, to: t.to, severity: 'error', message: "Unexpected '}' (nothing to close)" }); continue; }
    const s = guarded(top);
    if (s) program.push(s);
  }
  return { program, diagnostics };
}
