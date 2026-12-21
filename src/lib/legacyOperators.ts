// Retired operator types, and what loads in their place.
//
// Several small operators were folded into a bigger one (Radial Rainbow into Rainbow, Hue
// Rotate / Invert / Posterize into Color Adjust, Fade / Strobe into Solid Color, ...).
// Patterns saved before that still name the old type, so the app converts an old node into
// its replacement whenever it loads a pattern (deserializePattern) and whenever it sends one
// to a board (sendSinglePatternToDevice). The firmware knows nothing about this: flash is
// precious, so it carries no table; a board still holding an old pattern skips the node it
// doesn't know until the app sends it again.
//
// A simple entry renames parameters (in p, x and m) and starts `fixed` ones at a given value
// (the mode, and old defaults that differ from the new ones); a stored value, after renaming,
// still wins. An entry with `convert` rewrites the node itself (Fade / Strobe → Solid Color
// turn a hue and saturation into a color). Either way the replacement renders the node exactly
// as the old operator did (checked against the engine from before the merge), except that
// Fade could also dim an input, and that input is dropped.
import type { SerializedNode, SerializedPattern } from './patternSerializer';

export interface LegacyOperator {
  to: string;
  renames?: Record<string, string>;
  fixed?: Record<string, number>;
  /** Builds the replacement's p (and x / m) from the old node. */
  convert?: (n: SerializedNode) => Pick<SerializedNode, 'p' | 'x' | 'm'>;
}

/** FastLED's hsv2rgb_rainbow at full value (FASTLED_SCALE8_FIXED), as "#rrggbb". */
export function fastledHueToHex(hue: number, sat: number): string {
  const h = Math.max(0, Math.min(255, Math.floor(hue))), s = Math.max(0, Math.min(255, Math.floor(sat)));
  const scale8 = (i: number, sc: number) => (i * (1 + sc)) >> 8;
  const scale8video = (i: number, sc: number) => ((i * sc) >> 8) + (i && sc ? 1 : 0);
  const offset8 = (h & 0x1f) << 3;
  const third = scale8(offset8, 85), twothirds = scale8(offset8, 170);
  let r: number, g: number, b: number;
  if (!(h & 0x80)) {
    if (!(h & 0x40)) {
      if (!(h & 0x20)) { r = 255 - third; g = third; b = 0; }
      else { r = 171; g = 85 + third; b = 0; }
    } else if (!(h & 0x20)) { r = 171 - twothirds; g = 170 + third; b = 0; }
    else { r = 0; g = 255 - third; b = third; }
  } else if (!(h & 0x40)) {
    if (!(h & 0x20)) { r = 0; g = 171 - twothirds; b = 85 + twothirds; }
    else { r = third; g = 0; b = 255 - third; }
  } else if (!(h & 0x20)) { r = 85 + third; g = 0; b = 171 - third; }
  else { r = 170 + third; g = 0; b = 85 - third; }
  if (s !== 255) {
    if (s === 0) { r = g = b = 255; }
    else {
      const desat = scale8video(255 - s, 255 - s), satscale = 255 - desat;
      r = (scale8(r, satscale) + desat) & 255; g = (scale8(g, satscale) + desat) & 255; b = (scale8(b, satscale) + desat) & 255;
    }
  }
  return '#' + [r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('');
}

/** Fade / Strobe → Solid Color: the hue + saturation become one color; speeds become a rate. */
function toSolid(n: SerializedNode, d: { hue: number; saturation: number }, effect: number,
  rate: (p: Record<string, any>) => number, extra: (p: Record<string, any>) => Record<string, any> = () => ({})) {
  const p = n.p ?? {};
  const color = fastledHueToHex(Number(p.hue ?? d.hue), Number(p.saturation ?? d.saturation));
  return { p: { color, effect, rate: rate(p), ...extra(p) } };
}

export const LEGACY_OPERATORS: Record<string, LegacyOperator> = {
  radial_rainbow: { to: 'rainbow', fixed: { style: 1 } },
  huegray: { to: 'lumahue', fixed: { direction: 1 } },
  huerotate: { to: 'coloradjust', renames: { speed: 'hue_speed', offset: 'hue' }, fixed: { hue_speed: 30 } },
  invert: { to: 'coloradjust', renames: { amount: 'invert' }, fixed: { invert: 1 } },
  posterize: { to: 'coloradjust', renames: { levels: 'posterize' }, fixed: { posterize: 3 } },
  scroll: { to: 'tile', renames: { speed: 'scroll' }, fixed: { tilesX: 1, tilesY: 1, scroll: 30 } },
  // Fade's speed was radians per second; Solid's rate is cycles per second. Fade could also
  // dim an input; that input is dropped (Blend Multiply with a pulsing Solid does it now).
  fade: { to: 'solid', convert: (n) => toSolid(n, { hue: 30, saturation: 255 }, 1, (p) => Number(p.speed ?? 1) / (2 * Math.PI)) },
  strobe: { to: 'solid', convert: (n) => toSolid(n, { hue: 0, saturation: 0 }, 2, (p) => Number(p.rate ?? 2), (p) => ({ duty: Number(p.duty_cycle ?? 0.1) })) },
};

function renameKeys<T>(rec: Record<string, T> | undefined, renames: Record<string, string> | undefined) {
  if (!rec) return undefined;
  const out: Record<string, T> = {};
  for (const [k, v] of Object.entries(rec)) out[renames?.[k] ?? k] = v;
  return out;
}

/** One node with a retired type, as its replacement; any other node is returned as is. */
/**
 * Clock used to take a "zone" (0 = local, 1 = fixed) and "tz", a fixed offset in hours from UTC.
 * Now it's always local time plus "hours". A fixed-offset clock becomes the whole-hour difference
 * from this phone's time zone (right for the person who set it, until their next DST change);
 * a local one just drops the unused offset.
 */
function isOldClock(n: SerializedNode): boolean {
  return n?.t === 'clock' && !!n.p && ('tz' in n.p || 'zone' in n.p);
}
function migrateClock(n: SerializedNode): SerializedNode {
  const { tz, zone, ...p } = n.p as Record<string, any>;
  if (Number(zone) === 1) {
    const localH = -new Date().getTimezoneOffset() / 60;
    const h = Math.round(Number(tz ?? 0) - localH);
    if (h) p.hours = Math.max(-23, Math.min(23, h));
  }
  const out: SerializedNode = { ...n, p };
  for (const k of ['x', 'm'] as const) {
    if (n[k]) { const { tz: _t, zone: _z, ...rest } = n[k] as Record<string, any>; out[k] = rest as any; }
  }
  return out;
}

/**
 * Parameters renamed within an operator that kept its type: a stored value under the old name
 * moves to the new one (in p, x and m), unless the node already has the new name.
 */
export const RENAMED_PARAMS: Record<string, Record<string, string>> = {
  // Rainbow's "frequency" only set the radial ring count; as "density" it also sets how many
  // hue cycles the linear style spans. 1 renders both styles exactly as before.
  rainbow: { frequency: 'density' },
};

function hasRenamedParams(n: SerializedNode): boolean {
  const r = n && RENAMED_PARAMS[n.t];
  if (!r) return false;
  return Object.keys(r).some((k) => (['p', 'x', 'm'] as const).some((f) => n[f] && k in (n[f] as object)));
}

function renameParams(n: SerializedNode): SerializedNode {
  if (!hasRenamedParams(n)) return n;
  const r = RENAMED_PARAMS[n.t];
  const out: SerializedNode = { ...n };
  for (const f of ['p', 'x', 'm'] as const) {
    const rec = n[f] as Record<string, any> | undefined;
    if (!rec) continue;
    const moved: Record<string, any> = {};
    for (const [k, v] of Object.entries(rec)) {
      const to = r[k];
      if (to && to in rec) continue; // the new name already holds a value: keep it
      moved[to ?? k] = v;
    }
    out[f] = moved as any;
  }
  return out;
}

export function migrateLegacyNode(n: SerializedNode): SerializedNode {
  return renameParams(migrateLegacyType(n));
}

function migrateLegacyType(n: SerializedNode): SerializedNode {
  if (isOldClock(n)) return migrateClock(n);
  const lo = n && LEGACY_OPERATORS[n.t];
  if (!lo) return n;
  if (lo.convert) {
    const { i: _i, i2: _i2, x: _x, m: _m, p: _p, ...rest } = n;
    return { ...rest, t: lo.to, ...lo.convert(n) };
  }
  const p = { ...lo.fixed, ...renameKeys(n.p, lo.renames) };
  const out: SerializedNode = { ...n, t: lo.to, p };
  if (n.x) out.x = renameKeys(n.x, lo.renames);
  if (n.m) out.m = renameKeys(n.m, lo.renames);
  return out;
}

/** The pattern with every retired node type replaced (the same object when there are none). */
export function migrateLegacyPattern<P extends SerializedPattern>(sp: P): P {
  if (!sp?.nodes?.some((n) => n && (LEGACY_OPERATORS[n.t] || isOldClock(n) || hasRenamedParams(n)))) return sp;
  return { ...sp, nodes: sp.nodes.map(migrateLegacyNode) };
}
