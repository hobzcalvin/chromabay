import { codeFlags, CODE_FLAG } from './script/codeHeader';

// How many image inputs each operator consumes — an EDITOR concern (which input handles to
// draw, what connections to allow). The renderer always passes in1/in2; generators simply
// ignore them, so this never affects rendering, only the graph UI.
//
// Ground truth is the C++ operators' render() signatures (native/*Operator.h): a GENERATOR
// comments out its first input param (`CRGB* /* inputBuffer1 */`), a TRANSFORM names it, and
// `blend` names both. Keep this in sync when adding operators — a new generator not listed
// here just falls back to 1 (a harmless, ignored input handle), same as before.
// src/lib/tests/operators.test.ts checks these lists against what each operator reads.
const GENERATORS = new Set<string>([
  'bands', 'fire', 'gradient', 'interference', 'movingblob', 'perlinnoise', 'plasma',
  'rainbow', 'raindrops', 'static', 'svgfill', 'symbol',
  'test', 'text', 'clock', 'venn', 'wave',
  'osc', 'shape', 'solid', 'voronoi', 'quasicrystal', 'pinwheel', 'particles',
  'audio', 'motion', 'sand', 'fluid', 'gforce',
]);

// Operators that read BOTH inputs (named `inputBuffer1` and `inputBuffer2` in render()).
// `script` (the Code node) has the dual-input wiring (handles `input-1`/`input-2`, serialized as
// `i`/`i2`), but which of them it actually SHOWS depends on its program: see nodeInputHandles().
const DUAL_INPUT = new Set<string>(['blend', 'displace', 'script']);

/** 0 = generator (no input), 1 = transform (+ the Output node), 2 = blend. */
export function operatorInputCount(type: string | undefined): 0 | 1 | 2 {
  if (type && DUAL_INPUT.has(type)) return 2;
  if (type === 'output') return 1;      // the Output node takes exactly one input
  if (type && GENERATORS.has(type)) return 0;
  return 1;
}

export const isGeneratorType = (type: string | undefined): boolean => operatorInputCount(type) === 0;
/** Two image inputs (handles `input-1` and `input-2`; serialized as `i` and `i2`). */
export const isDualInputType = (type: string | undefined): boolean => operatorInputCount(type) === 2;

/**
 * The input handles a node offers, in order. Fixed per type except the Code node, whose
 * handles follow its compiled program: `input-1` only if the code reads `in1`, `input-2` only
 * if it reads `in2` (a pure generator script has none).
 */
export function nodeInputHandles(type: string | undefined, code?: string | null): string[] {
  if (type === 'script') {
    const f = codeFlags(code);
    const out: string[] = [];
    if (f & CODE_FLAG.IN1) out.push('input-1');
    if (f & CODE_FLAG.IN2) out.push('input-2');
    return out;
  }
  const n = operatorInputCount(type);
  return n === 2 ? ['input-1', 'input-2'] : n === 1 ? ['input'] : [];
}

/** Horizontal position (CSS left) for each of `count` input handles. */
export function handleLeft(index: number, count: number): string {
  return count === 2 ? (index === 0 ? '30%' : '70%') : '50%';
}
