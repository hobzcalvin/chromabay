// The "neutral" value of a slider: where the control has no effect, which is what double-click
// (double-tap on a phone) sets it to in the node editor. Feedback's zoom goes to 1 and its
// rotate to 0 (no zoom, no turning), Transform's scales to 1, a speed to 0 (still).
//
// Not every control has such a value: a hue, a saturation, a size or a count is a choice
// rather than an effect laid on top. Those fall back to the node's default, as double-click
// always did. App-only: it changes what the editor sets, never what the engine does.

/** Motion and offsets: 0 is "none" (no movement, no shift, no turn). */
const ZERO = new Set([
  'speed', 'spin', 'rotate', 'rotation', 'twist', 'flow', 'wobble', 'scroll', 'warp',
  'dx', 'dy', 'x', 'y', 'moveX', 'moveY', 'shearX', 'shearY', 'perspectiveX', 'perspectiveY',
  'offset', 'hours', 'offset_x', 'offset_y', 'shift', 'hue_shift', 'hueShift', 'hue_speed', 'invert', 'posterize',
  'trail', 'trails',
]);

/** Scale factors: 1 is "unchanged". */
const ONE = new Set([
  'zoom', 'scaleX', 'scaleY', 'contrast', 'gamma', 'red', 'green', 'blue', 'gain', 'repeat', 'cycles',
  'tilesX', 'tilesY', 'segments',
]);

/** Where a name means something else on one node. Keyed `${nodeType}.${param}`; null = no
 *  neutral (use the default). */
const BY_NODE: Record<string, number | null> = {
  'test.x': null, 'test.y': null, // a pixel position, not an offset
  'coloradjust.brightness': 0, // added, -1..1 (Solid Color's brightness is a level: keeps its default)
  'coloradjust.saturation': 1, // a multiplier here, not 0..255
  'coloradjust.hue': 0,        // a shift here, not a color
  'polar.spin': 0,
};

export interface SliderParam { name: string; default: any; min?: number; max?: number }

/** The value double-click sets: neutral where the control has one in range, else the default. */
export function neutralValue(nodeType: string | undefined, p: SliderParam): number {
  const def = Number(p.default);
  const key = `${nodeType}.${p.name}`;
  const want = key in BY_NODE ? BY_NODE[key] : ZERO.has(p.name) ? 0 : ONE.has(p.name) ? 1 : null;
  if (want === null) return def;
  const lo = p.min ?? -Infinity, hi = p.max ?? Infinity;
  return want >= lo && want <= hi ? want : def;
}
