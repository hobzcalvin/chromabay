// CodeMirror support for ChromaScript: highlighting, autocomplete, lint, hover docs and the
// "what am I typing" hint (the signature of the call around the cursor). All of it is built
// from the compiler's own tables (builtins.ts) and its compile result, so the editor never
// disagrees with what actually compiles.
import { StreamLanguage, HighlightStyle, syntaxHighlighting, type StreamParser } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Completion, CompletionContext, CompletionResult } from '@codemirror/autocomplete';
import { snippetCompletion } from '@codemirror/autocomplete';
import { linter, type Diagnostic as CMDiagnostic } from '@codemirror/lint';
import { hoverTooltip, EditorView, Decoration, ViewPlugin, WidgetType, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import type { EditorState, Extension } from '@codemirror/state';
import { BUILTINS, BUILTIN_BY_NAME, builtinDoc, signature, type BuiltinDoc } from './builtins';
import { KEYWORDS } from './lexer';
import { compileScript, type SymbolInfo } from './index';

// ── Highlighting ────────────────────────────────────────────────────────────
const VALUE_NAMES = new Set(BUILTINS.filter((b) => b.kind === 'variable' || b.kind === 'constant' || (b.kind === 'texture' && !b.args)).map((b) => b.name));
const CALL_NAMES = new Set(BUILTINS.filter((b) => b.kind === 'function' || b.kind === 'texture').map((b) => b.name));
const METHOD_NAMES = new Set(BUILTINS.filter((b) => b.kind === 'method').map((b) => b.name));

interface LexState { afterDot: boolean; inBlockComment: boolean; afterDecl: boolean; depth: number }

const parser: StreamParser<LexState> = {
  name: 'chromascript',
  startState: () => ({ afterDot: false, inBlockComment: false, afterDecl: false, depth: 0 }),
  copyState: (s) => ({ ...s }),
  indent(state, textAfter, cx) {
    const closing = /^\s*[)}\]]/.test(textAfter) ? 1 : 0;
    return Math.max(0, state.depth - closing) * cx.unit;
  },
  token(stream, state) {
    if (state.inBlockComment) {
      if (stream.skipTo('*/')) { stream.next(); stream.next(); state.inBlockComment = false; } else stream.skipToEnd();
      return 'blockComment';
    }
    if (stream.eatSpace()) return null;
    if (stream.match('//')) { stream.skipToEnd(); return 'lineComment'; }
    if (stream.match('/*')) { state.inBlockComment = true; return 'blockComment'; }
    if (stream.match(/^#[0-9a-fA-F]{6}\b/) || stream.match(/^#[0-9a-fA-F]{3}\b/)) { state.afterDot = false; return 'color'; }
    if (stream.match(/^0[xX][0-9a-fA-F]+/) || stream.match(/^(\d+(\.(?!\.)\d*)?|\.\d+)([eE][+-]?\d+)?/)) { state.afterDot = false; return 'number'; }
    const q = stream.peek();
    if (q === '"' || q === "'") {
      stream.next();
      let c: string | void;
      while ((c = stream.next()) != null) { if (c === '\\') stream.next(); else if (c === q) break; }
      state.afterDot = false;
      return 'string';
    }
    const word = stream.match(/^[A-Za-z_][A-Za-z0-9_]*/) as RegExpMatchArray | null;
    if (word) {
      const w = word[0];
      const wasDot = state.afterDot, wasDecl = state.afterDecl;
      state.afterDot = false;
      state.afterDecl = w === 'fn' || w === 'let' || w === 'var' || w === 'param';
      if (wasDecl) return w === 'fn' ? 'keyword' : 'definition';
      if (w === 'private' && /^\s+param\b/.test(stream.string.slice(stream.pos))) return 'keyword'; // contextual: private param
      if (w === 'name' && /^\s+"/.test(stream.string.slice(stream.pos))) return 'keyword'; // contextual: name "…"
      if (KEYWORDS.has(w)) return w === 'true' || w === 'false' ? 'atom' : 'keyword';
      if (wasDot) return METHOD_NAMES.has(w) ? 'method' : 'property';
      const isCall = /^\s*\(/.test(stream.string.slice(stream.pos));
      if (isCall && CALL_NAMES.has(w)) return 'builtinFn';
      if (VALUE_NAMES.has(w)) return 'builtinVar';
      return isCall ? 'call' : 'variable';
    }
    if (stream.match('..')) { state.afterDot = false; return 'operator'; }
    if (stream.eat('.')) { state.afterDot = true; return 'punctuation'; }
    const ch = stream.next()!;
    state.afterDot = false;
    state.afterDecl = false;
    if ('({['.includes(ch)) state.depth++;
    else if (')}]'.includes(ch)) state.depth = Math.max(0, state.depth - 1);
    if ('(){}[],'.includes(ch)) return 'punctuation';
    return 'operator';
  },
  tokenTable: {
    lineComment: t.lineComment, blockComment: t.blockComment, color: t.color, number: t.number,
    string: t.string, keyword: t.keyword, atom: t.bool, definition: t.definition(t.variableName),
    method: t.function(t.propertyName), property: t.propertyName, builtinFn: t.standard(t.function(t.variableName)),
    builtinVar: t.standard(t.variableName), call: t.function(t.variableName), variable: t.variableName,
    operator: t.operator, punctuation: t.punctuation,
  },
  languageData: { indentOnInput: /^\s*[)}\]]$/, commentTokens: { line: '//', block: { open: '/*', close: '*/' } }, closeBrackets: { brackets: ['(', '[', '{', '"'] } },
};

export const chromaScriptLanguage = StreamLanguage.define(parser);

export const chromaHighlight = HighlightStyle.define([
  { tag: [t.lineComment, t.blockComment], color: '#6b7a8f', fontStyle: 'italic' },
  { tag: t.keyword, color: '#c792ea', fontWeight: '600' },
  { tag: [t.number, t.bool], color: '#f78c6c' },
  { tag: t.string, color: '#c3e88d' },
  { tag: t.color, color: '#ffcb6b' },
  { tag: t.definition(t.variableName), color: '#82aaff', fontWeight: '600' },
  { tag: t.standard(t.function(t.variableName)), color: '#89ddff' },
  { tag: t.standard(t.variableName), color: '#7fdbca' },
  { tag: t.function(t.propertyName), color: '#89ddff', fontStyle: 'italic' },
  { tag: t.propertyName, color: '#b2ccd6' },
  { tag: t.function(t.variableName), color: '#82aaff' },
  { tag: t.variableName, color: '#e6edf3' },
  { tag: t.operator, color: '#89ddff' },
  { tag: t.punctuation, color: '#9aa4b2' },
]);

// ── Color swatches next to #hex literals ────────────────────────────────────
class SwatchWidget extends WidgetType {
  constructor(readonly color: string) { super(); }
  eq(o: SwatchWidget) { return o.color === this.color; }
  toDOM() {
    const s = document.createElement('span');
    s.className = 'cm-swatch';
    s.style.background = this.color;
    return s;
  }
}
function swatches(view: EditorView): DecorationSet {
  const out = [];
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    const re = /#(?:[0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      // Skip ones inside a // comment on the same line.
      const lineStart = text.lastIndexOf('\n', m.index) + 1;
      if (text.slice(lineStart, m.index).includes('//')) continue;
      out.push(Decoration.widget({ widget: new SwatchWidget(m[0]), side: -1 }).range(from + m.index));
    }
  }
  return Decoration.set(out);
}
const swatchPlugin = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(v: EditorView) { this.decorations = swatches(v); }
  update(u: ViewUpdate) { if (u.docChanged || u.viewportChanged) this.decorations = swatches(u.view); }
}, { decorations: (v) => v.decorations });

// ── Docs ────────────────────────────────────────────────────────────────────
function esc(s: string) { return s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!)); }

export function docHtml(b: BuiltinDoc): string {
  const args = (b.args ?? []).filter((a) => a.doc).map((a) => `<li><code>${esc(a.name)}</code> ${esc(a.doc!)}</li>`).join('');
  return `<div class="cs-doc"><div class="cs-sig"><code>${esc(signature(b))}</code>${b.returns && b.returns !== 'void' ? ` <span class="cs-ret">→ ${b.returns}</span>` : ''}</div>`
    + `<p>${esc(b.doc)}</p>${args ? `<ul>${args}</ul>` : ''}${b.example ? `<pre>${esc(b.example)}</pre>` : ''}</div>`;
}
function symbolHtml(s: SymbolInfo): string {
  return `<div class="cs-doc"><div class="cs-sig"><code>${esc(s.detail)}</code> <span class="cs-ret">${s.kind}</span></div>${s.doc ? `<p>${esc(s.doc)}</p>` : ''}</div>`;
}
const domFrom = (html: string) => { const d = document.createElement('div'); d.innerHTML = html; return d; };

// ── Autocomplete ────────────────────────────────────────────────────────────
const KIND_TYPE: Record<string, string> = { variable: 'variable', constant: 'constant', function: 'function', texture: 'class', method: 'method', keyword: 'keyword' };
const callSnippet = (b: BuiltinDoc) => {
  const min = b.minArgs ?? (b.args ?? []).filter((a) => a.def === undefined).length;
  const req = (b.args ?? []).slice(0, min).map((a) => `\${${a.name}}`);
  return `${b.name}(${req.join(', ')})\${}`;
};
const KEYWORD_SNIPPETS: Record<string, string> = {
  pixel: 'pixel {\n\t${}\n}',
  frame: 'frame {\n\t${}\n}',
  fn: 'fn ${name}(${args}) {\n\treturn ${}\n}',
  for: 'for ${i} in ${0}..${10} {\n\t${}\n}',
  if: 'if ${condition} {\n\t${}\n}',
  while: 'while ${condition} {\n\t${}\n}',
  param: 'param ${name} = ${0.5} in ${0}..${1}',
};

function completionFor(b: BuiltinDoc): Completion {
  const base = { label: b.name, type: KIND_TYPE[b.kind] ?? 'variable', detail: b.args ? signature(b).slice(b.name.length + (b.kind === 'method' ? 1 : 0)) : b.returns ?? '', info: () => domFrom(docHtml(b)), boost: b.kind === 'keyword' ? -1 : 0 };
  if (b.kind === 'keyword' && KEYWORD_SNIPPETS[b.name]) return snippetCompletion(KEYWORD_SNIPPETS[b.name], base);
  if (b.args) return snippetCompletion(callSnippet(b), base);
  return base;
}
const GLOBAL_COMPLETIONS = BUILTINS.filter((b) => b.kind !== 'method').map(completionFor);
const METHOD_COMPLETIONS = BUILTINS.filter((b) => b.kind === 'method').map(completionFor);
const SWIZZLES: Completion[] = ['x', 'y', 'r', 'g', 'b'].map((s) => ({ label: s, type: 'property', detail: 'component', boost: -2 }));
for (const k of KEYWORDS) if (!BUILTIN_BY_NAME.has(k)) GLOBAL_COMPLETIONS.push({ label: k, type: 'keyword', boost: -1 });

export function chromaCompletions(getSymbols: () => SymbolInfo[]) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/[A-Za-z_][A-Za-z0-9_]*/);
    const before = ctx.state.sliceDoc(Math.max(0, (word?.from ?? ctx.pos) - 1), word?.from ?? ctx.pos);
    // Inside a comment or string: nothing.
    const line = ctx.state.doc.lineAt(ctx.pos);
    const upto = line.text.slice(0, ctx.pos - line.from);
    if (upto.includes('//') || (upto.split('"').length - 1) % 2 === 1) return null;
    if (before === '.') {
      return { from: word?.from ?? ctx.pos, options: [...METHOD_COMPLETIONS, ...SWIZZLES], validFor: /^[A-Za-z0-9_]*$/ };
    }
    if (!word && !ctx.explicit) return null;
    if (word && /^\d/.test(word.text)) return null;
    const seen = new Set<string>();
    const user: Completion[] = [];
    for (const s of getSymbols()) {
      if (seen.has(s.name)) continue;
      seen.add(s.name);
      user.push({ label: s.name, type: s.kind === 'fn' ? 'function' : s.kind === 'param' ? 'property' : 'variable', detail: s.detail, info: s.doc, boost: 2 });
    }
    return { from: word?.from ?? ctx.pos, options: [...user, ...GLOBAL_COMPLETIONS.filter((c) => !seen.has(c.label))], validFor: /^[A-Za-z0-9_]*$/ };
  };
}

// ── Lint ────────────────────────────────────────────────────────────────────
export function chromaLinter(delay = 250): Extension {
  return linter((view) => {
    const r = compileScript(view.state.doc.toString());
    const len = view.state.doc.length;
    return r.diagnostics.map((d): CMDiagnostic => {
      const from = Math.max(0, Math.min(d.from, len));
      let to = Math.max(from, Math.min(d.to, len));
      // A zero-width error at the very end still needs something to underline.
      if (to === from && from > 0 && from === len) return { from: from - 1, to: from, severity: d.severity, message: d.message };
      if (to === from && from < len) to = from + 1;
      return { from, to, severity: d.severity, message: d.message };
    });
  }, { delay });
}

// ── Hover docs ──────────────────────────────────────────────────────────────
export function wordAt(state: EditorState, pos: number): { from: number; to: number; text: string } | null {
  const line = state.doc.lineAt(pos);
  let a = pos - line.from, b = a;
  while (a > 0 && /[A-Za-z0-9_]/.test(line.text[a - 1])) a--;
  while (b < line.text.length && /[A-Za-z0-9_]/.test(line.text[b])) b++;
  if (a === b || !/[A-Za-z_]/.test(line.text[a])) return null;
  return { from: line.from + a, to: line.from + b, text: line.text.slice(a, b) };
}

/** Documentation for the identifier at `pos` (a user symbol first, then a built-in). */
export function docAt(state: EditorState, pos: number, symbols: SymbolInfo[]): { html: string; from: number; to: number } | null {
  const w = wordAt(state, pos);
  if (!w) return null;
  const prev = state.sliceDoc(Math.max(0, w.from - 1), w.from);
  const next = state.sliceDoc(w.to, Math.min(state.doc.length, w.to + 40)).trimStart();
  if (prev !== '.') {
    // The nearest declaration of this name before the use (locals shadow globals).
    const decl = symbols.filter((s) => s.name === w.text && s.from <= w.from).sort((a, b) => b.from - a.from)[0]
      ?? symbols.find((s) => s.name === w.text);
    if (decl) return { html: symbolHtml(decl), from: w.from, to: w.to };
  }
  const role = prev === '.' ? 'method' : next.startsWith('(') ? 'call' : 'value';
  const b = builtinDoc(w.text, role) ?? (KEYWORDS.has(w.text) ? builtinDoc(w.text) : undefined);
  return b ? { html: docHtml(b), from: w.from, to: w.to } : null;
}

export function chromaHover(getSymbols: () => SymbolInfo[]): Extension {
  return hoverTooltip((view, pos) => {
    const d = docAt(view.state, pos, getSymbols());
    if (!d) return null;
    return { pos: d.from, end: d.to, above: true, create: () => ({ dom: domFrom(d.html) }) };
  }, { hoverTime: 350 });
}

// ── Call hint: the call the cursor is inside, and which argument ────────────
export interface CallHint { doc: BuiltinDoc; arg: number }

export function callAt(state: EditorState, pos: number): CallHint | null {
  const text = state.sliceDoc(Math.max(0, pos - 400), pos);
  let depth = 0, commas = 0;
  for (let i = text.length - 1; i >= 0; i--) {
    const c = text[i];
    if (c === ')' || c === ']') depth++;
    else if (c === '(' || c === '[') {
      if (depth === 0) {
        if (c === '[') return null;
        const m = /([A-Za-z_][A-Za-z0-9_]*)\s*$/.exec(text.slice(0, i));
        if (!m) return null;
        const isMethod = text[i - m[0].length - 1] === '.';
        const doc = builtinDoc(m[1], isMethod ? 'method' : 'call');
        return doc && doc.args ? { doc, arg: commas } : null;
      }
      depth--;
    } else if (c === ',' && depth === 0) commas++;
    else if (c === '{' || c === '}') { if (depth === 0) return null; }
  }
  return null;
}

export function callHintHtml(h: CallHint): string {
  const b = h.doc;
  const min = b.minArgs ?? (b.args ?? []).filter((a) => a.def === undefined).length;
  const parts = (b.args ?? []).map((a, i) => {
    const s = esc(i >= min && a.def !== undefined ? `${a.name} = ${a.def}` : a.name);
    return i === h.arg ? `<b>${s}</b>` : s;
  });
  const cur = b.args?.[h.arg];
  return `<code>${b.kind === 'method' ? '.' : ''}${esc(b.name)}(${parts.join(', ')})</code>${cur?.doc ? ` — <span>${esc(cur.name)}: ${esc(cur.doc)}</span>` : ` — <span>${esc(b.doc)}</span>`}`;
}

export const chromaExtensions = (getSymbols: () => SymbolInfo[]): Extension[] => [
  chromaScriptLanguage,
  chromaScriptLanguage.data.of({ autocomplete: chromaCompletions(getSymbols) }),
  syntaxHighlighting(chromaHighlight),
  swatchPlugin,
  chromaLinter(),
  chromaHover(getSymbols),
];

export const chromaTheme = EditorView.theme({
  '&': { color: '#e6edf3', backgroundColor: '#0f1116', height: '100%', fontSize: '14px' },
  '.cm-content': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', caretColor: '#ffcc66', padding: '8px 0' },
  '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', lineHeight: '1.55' },
  '.cm-gutters': { backgroundColor: '#0f1116', color: '#4b5563', border: 'none' },
  '.cm-activeLine': { backgroundColor: 'rgba(255,255,255,0.035)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(255,255,255,0.05)', color: '#9aa4b2' },
  '&.cm-focused .cm-cursor': { borderLeftColor: '#ffcc66' },
  '&.cm-focused .cm-selectionBackground, .cm-selectionBackground, ::selection': { backgroundColor: 'rgba(74,158,255,0.30) !important' },
  '.cm-matchingBracket': { backgroundColor: 'rgba(255,255,255,0.12)', outline: '1px solid rgba(255,255,255,0.25)' },
  '.cm-tooltip': { backgroundColor: '#1b1f27', color: '#d7dde6', border: '1px solid #2e3440', borderRadius: '8px', maxWidth: '420px' },
  '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: '#2b4f80', color: '#fff' },
  '.cm-completionInfo': { padding: '8px 10px' },
  '.cm-completionDetail': { color: '#8b95a5', fontStyle: 'normal', marginLeft: '6px' },
  '.cm-tooltip-lint': { padding: '4px' },
  '.cm-diagnostic-error': { borderLeft: '3px solid #ff6b6b' },
  '.cm-diagnostic-warning': { borderLeft: '3px solid #ffcc66' },
  '.cm-lintRange-error': { backgroundImage: 'none', textDecoration: 'underline wavy #ff6b6b', textUnderlineOffset: '3px' },
  '.cm-lintRange-warning': { backgroundImage: 'none', textDecoration: 'underline wavy #ffcc66', textUnderlineOffset: '3px' },
  '.cm-swatch': { display: 'inline-block', width: '0.8em', height: '0.8em', borderRadius: '2px', margin: '0 3px 0 1px', verticalAlign: 'middle', border: '1px solid rgba(255,255,255,0.35)' },
  '.cs-doc': { fontSize: '12.5px', lineHeight: '1.45', padding: '2px 2px' },
  '.cs-doc p': { margin: '4px 0' },
  '.cs-doc ul': { margin: '4px 0', paddingLeft: '16px' },
  '.cs-doc pre': { margin: '6px 0 0', padding: '6px 8px', background: '#11141a', borderRadius: '6px', fontSize: '12px', whiteSpace: 'pre-wrap' },
  '.cs-sig code': { color: '#89ddff' },
  '.cs-ret': { color: '#8b95a5', fontSize: '11px' },
}, { dark: true });
