// Retired operator types, and what loads in their place: the app's copy of
// native/LegacyOperators.h (which explains the scheme). Several small operators were folded
// into a bigger one; patterns saved before that still name the old type, so loading maps an
// old node onto its replacement: new type, renamed parameters (in p, x and m), and `fixed`
// values (the mode, and old defaults that differ from the new ones) unless the node stored
// its own. src/lib/tests/legacy-operators.test.ts checks this table against the C++ one and
// that each migrated node renders exactly as the old operator did.
import type { SerializedNode, SerializedPattern } from './patternSerializer';

export interface LegacyOperator {
  to: string;
  renames?: Record<string, string>;
  fixed: Record<string, number>;
}

export const LEGACY_OPERATORS: Record<string, LegacyOperator> = {
  radial_rainbow: { to: 'rainbow', fixed: { style: 1 } },
  huegray: { to: 'lumahue', fixed: { direction: 1 } },
  huerotate: { to: 'coloradjust', renames: { speed: 'hue_speed', offset: 'hue' }, fixed: { hue_speed: 30 } },
  invert: { to: 'coloradjust', renames: { amount: 'invert' }, fixed: { invert: 1 } },
  posterize: { to: 'coloradjust', renames: { levels: 'posterize' }, fixed: { posterize: 3 } },
  scroll: { to: 'tile', renames: { speed: 'scroll' }, fixed: { tilesX: 1, tilesY: 1, scroll: 30 } },
};

function renameKeys<T>(rec: Record<string, T> | undefined, renames: Record<string, string> | undefined) {
  if (!rec) return undefined;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(rec)) out[renames?.[k] ?? k] = v;
  return out;
}

/** One node with a retired type, as its replacement; any other node is returned as is. */
export function migrateLegacyNode(n: SerializedNode): SerializedNode {
  const lo = n && LEGACY_OPERATORS[n.t];
  if (!lo) return n;
  const p = { ...lo.fixed, ...renameKeys(n.p, lo.renames) };
  const out: SerializedNode = { ...n, t: lo.to, p };
  if (n.x) out.x = renameKeys(n.x, lo.renames);
  if (n.m) out.m = renameKeys(n.m, lo.renames);
  return out;
}

/** The pattern with every retired node type replaced (the same object when there are none). */
export function migrateLegacyPattern<P extends SerializedPattern>(sp: P): P {
  if (!sp?.nodes?.some((n) => n && LEGACY_OPERATORS[n.t])) return sp;
  return { ...sp, nodes: sp.nodes.map(migrateLegacyNode) };
}
