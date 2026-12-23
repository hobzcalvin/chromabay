// WLED's presets.json → ChromaBay patterns.
//
// A WLED preset is a snapshot: brightness plus a list of segments, each with an effect number,
// speed, intensity, palette and up to three colors. Each becomes a pattern holding one Code node
// (ChromaScript, documentation/CHROMASCRIPT.md) that redraws those segments. The colors and
// sliders of a one-segment preset stay adjustable on the Interact page.
//
// The effects are rewritten from what they do, not ported line by line: WLED's own timing and
// slider ranges, but as a function of position and time. Those in SAME match closely; the rest
// of EFFECTS are the same kind of effect, with random details that differ. An effect with no
// entry gets its own colors slowly moving, and is named in the report. Pure: no I/O here.
import type { SerializedPattern } from './patternSerializer';
import { compileScript } from './script';
import { cleanNodeName, scriptNodeValues, scriptParams } from './script/nodeParams';
import { WLED_EFFECTS, WLED_PALETTES, FIRST_FIXED_PALETTE } from './wledTables';

export interface WledPresetOptions {
  /** The matrix size, when WLED was set up as one (1D presets have neither). */
  width?: number; height?: number;
  /** All LEDs, for presets that only cover part of the strip. */
  total?: number;
  /** The gamma ChromaBay will apply, so a dimmer preset ends up as dim as it was. */
  gamma?: number;
  /** WLED's custom palettes, by number: palette0.json is index 0. */
  palettes?: unknown[];
}

export interface WledPlaylist { id: number; name: string; presets: number[]; seconds: number; fade: number }

export interface WledPresets {
  /** Patterns by WLED preset number, in preset order. */
  patterns: { id: number; pattern: SerializedPattern; effects: string[]; match: 'same' | 'similar' | 'colors' }[];
  playlists: WledPlaylist[];
  /** Presets that turn the light off (what an "off" timer runs). */
  off: number[];
  /** The brightest preset's brightness (0..255): the device brightness that patterns are relative to. */
  brightness?: number;
  /** Presets that aren't a look (API commands, brightness only...), by name. */
  skipped: string[];
  /** Presets with too many segments for one pattern: only the first ones came over. */
  trimmed: string[];
}

type Obj = Record<string, any>;
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const byte = (v: unknown, def: number) => Math.max(0, Math.min(255, Math.round(num(v) ?? def)));
/** A number as source text. */
const f = (v: number) => String(Number(v.toFixed(5)));

// ---- Effects --------------------------------------------------------------------------------
// Expressions / statements using: p (0..1 along the segment), i (LED number in it), n (its
// length), sx and ix (speed and intensity, 0..255), ms (time), qx qy (0..1 across/down it).
// C1 C2 C3: the segment's colors, C1 following the palette when one is picked, like WLED.
// PAL(v): the palette at v, wrapping. WHEEL(v): the same, or the rainbow with no palette.
interface Fx { body: string; same?: boolean }
const same = (body: string): Fx => ({ body, same: true });
const like = (body: string): Fx => ({ body });

const wipe = (sweep: boolean, a = 'C1', b = 'C2') => `let k = ms / (750 + (255 - sx) * 150)
let g = fract(k)
let q = ${sweep ? 'g < 0.5 ? p : 1 - p' : 'p'}
return (q < fract(g * 2)) == (g < 0.5) ? ${a} : ${b}`;
const twinkle = (color: string, bg: string) => `let r = hash(i, 3)
let k = ms * (sx + 24) / 200000 * (0.6 + r) + hash(i, 7) * 9
let on = hash(i, floor(k)) < ix / 255 * 0.8 + 0.05 ? sin(fract(k) * PI) : 0
return mix(${bg}, ${color}, on * on)`;
const sparkle = (color: string, bg: string, count = '1') => `let k = floor(ms / (10 + (255 - sx) * 2))
return hash(i, k) < ${count} / n ? ${color} : ${bg}`;
const strobe = (color: string, bg: string, duty: string) => `let c = (255 - sx) * 20 + 48
return mod(ms, c) < ${duty} ? ${color} : ${bg}`;
const chase = (a: string, b: string, c: string) => `let w = (1 + ix * n / 1024) / n
let d = fract(p - ms * (floor(sx / 4) + 1) / 65536)
return d < w ? ${b} : d < 2 * w ? ${c} : ${a}`;
const scanner = (dual: boolean) => `let k = ms * (sx + 8) / 400000
let tri = triangle(k)
let back = fract(k) < 0.5 ? 1 : -1
let trail = 0.04 + ix / 255 * 0.5
let d = (tri - p) * back
let v = d >= -1 / n && d < trail ? 1 - max(d, 0) / trail : 0
${dual ? `let e = (tri - (1 - p)) * back
let w = e >= -1 / n && e < trail ? 1 - max(e, 0) / trail : 0
return mix(mix(C2, C3, w * w), C1, v * v)` : 'return mix(C2, C1, v * v)'}`;
const comet = (color: string, count = 1) => `let v = 0
for k in 0..${count} {
  let d = fract(ms * (floor(sx / 4) + 1 + k * 5) / 65536 + k * 0.37 - p)
  v = max(v, 1 - d / (0.08 + (255 - ix) / 255 * 0.5))
}
return mix(C2, ${color}, v * v)`;
const noisePal = (speed: string, scale: string) => `return PAL(perlin(i * ${scale}, i * ${scale} * 0.6 + ms * ${speed}, ms * ${speed} * 0.7) * 1.4)`;
const balls = (count: string) => `let c = C2
for k in 0..${count} {
  let h = abs(sin(ms * (sx + 40) / 110000 * (1 + k * 0.23) + k * 1.7))
  if abs(p - h) < 1.2 / n + 0.01 { c = PAL(k / ${count}) }
}
return c`;
const ripples = (color: string) => `let c = C2
for k in 0..4 {
  let q = ms * (sx + 40) / 500000 + k * 0.25
  let at = hash(floor(q), k)
  let d = abs(abs(p - at) - fract(q) * 0.35)
  c = mix(c, ${color}, clamp(1 - d * 18) * (1 - fract(q)) * step(k, ix / 64))
}
return c`;
const fire = `let up = tall ? 1 - qy : p
let side = tall ? qx * nx * 0.22 : 0
let s = ms * (0.0008 + ix / 255 * 0.0016)
let h = fbm(side, up * 3.5 - s * 1.6, s * 0.5, 3) * 1.7 - up * (0.55 + sx / 255 * 0.9)
let v = clamp(h + 0.1)`;
const heat = 'DEFPAL ? palette(v, #000000, #a01000, #ff5000, #ffc030, #fff0b0) : PAL(v * 0.94) * smoothstep(0, 0.12, v)';
const level = (from: string) => `let v = ${from}
return p < v ? PAL(p * 0.94) : C2`;
const bands = `let b = floor(qx * 16) / 16
return 1 - qy < band(b) * (0.5 + ix / 255) ? PAL(b * 0.94) : C2`;
const blobs = `let v = 0
for k in 0..4 {
  let s = ms * (sx + 30) / 300000
  let a = 0.5 + 0.4 * sin(s * (1.3 + k * 0.31) + k * 2.1)
  let b = 0.5 + 0.4 * cos(s * (1.1 + k * 0.43) + k * 1.3)
  v += 0.02 / ((qx - a) * (qx - a) + (qy - b) * (qy - b) + 0.012)
}
return PAL(clamp(v / 4) * 0.94) * clamp(v)`;
const field2d = `let s = ms * (sx + 16) / 400000
let z = 1 + ix / 64
let v = sin((qx - 0.5) * 6 * z + s * 7) + sin((qy - 0.5) * 5 * z - s * 5) + sin((qx + qy) * 4 * z + s * 3) + sin(length(vec2(qx - 0.5, qy - 0.5)) * 9 * z - s * 6)
return PAL(v / 8 + 0.5)`;
const swirl2d = `let a = qx - 0.5
let b = qy - 0.5
let r = length(vec2(a, b))
let s = ms * (sx + 16) / 300000
return PAL(atan2(b, a) / TAU + r * (0.5 + ix / 128) - s) * clamp(1.3 - r)`;
const rainCols = `let s = ms * (sx + 20) / 60000 * (0.6 + hash(floor(qx * nx), 1) * 0.8)
let d = fract(s + hash(floor(qx * nx), 5) - qy * 0.7)
let on = hash(floor(qx * nx), floor(s - qy * 0.7)) < ix / 300 + 0.15 ? 1 : 0
return `;
const wavePal = (color: string) => `let s = ms * (sx + 8) / 500000
let b = 0.45 + 0.55 * wave(p * (1 + ix / 80) * 1.7 - s * 3 + sin(s * 2))
return ${color}(p * 0.8 + s * 0.6 + 0.15 * sin(p * 5 + s * 3)) * b`;

const EFFECTS: Record<number, Fx> = {
  0: same('return RAW1'),
  1: same(strobe('C1', 'C2', 'c * ix / 256 + 24')),
  2: same('let k = fract(ms * (floor(sx / 8) + 10) / 65536) / 0.8\nreturn mix(C2, C1, 0.12 + 0.88 * (k < 1 ? sin(k * PI) : 0))'),
  3: same(wipe(false)),
  4: same(wipe(false, 'WHEEL(hash(floor(k), 1))', 'WHEEL(hash(floor(k - 0.5), 2))')),
  5: same('let k = ms / (200 + (255 - sx) * 50)\nreturn mix(WHEEL(hash(floor(k), 1)), WHEEL(hash(floor(k) + 1, 1)), clamp(fract(k) * 255 / max(ix, 1)))'),
  6: same(wipe(true)),
  7: same('let k = floor(ms / (50 + (255 - sx) * 15) * max(ix, 8) / 255 + hash(i, 9))\nreturn WHEEL(hash(i, k))'),
  8: same('return mix(WHEEL(ms * (floor(sx / 4) + 2) / 65536), #ffffff, max(0, 128 - ix) / 255)'),
  9: same('return WHEEL(p * 2 ** (floor(ix / 29) - 4) + ms * (floor(sx / 4) + 2) / 65536)'),
  10: same('let w = 1 / n + ix / 512\nlet a = triangle(ms / (750 + (255 - sx) * 150)) * (1 - w)\nreturn p >= a && p < a + w ? C1 : C2'),
  11: same('let w = 1 / n + ix / 512\nlet a = triangle(ms / (750 + (255 - sx) * 150)) * (1 - w)\nreturn p >= a && p < a + w ? C1 : 1 - p >= a && 1 - p < a + w ? C3 : C2'),
  12: same('return mix(C2, C1, triangle(ms * (floor(sx / 8) + 10) / 65536))'),
  13: same('let w = 3 + floor(ix / 16)\nreturn mod(i - floor(ms / (305 - sx)), w) < 1 ? C1 : C2'),
  14: same('let w = 3 + floor(ix / 16)\nreturn mod(i - floor(ms / (305 - sx)), w) < 1 ? WHEEL(ms * (floor(sx / 4) + 2) / 65536) : C2'),
  15: same('return mix(C2, C1, wave((i * floor(ix / 4) - ms * sx / 512) / 256))'),
  16: same('return mix(C2, C1, wave(0.25 + fract((ms * sx / 512 - i * floor(ix / 4)) / 256) * 0.5))'),
  17: same(twinkle('C1', 'C2')),
  18: like('let k = triangle(ms * (sx + 10) / 1200000)\nreturn hash(i, 1) < k * (1.2 + ix / 255) ? C1 : C2'),
  19: like('let k = ms * (sx + 10) / 1200000\nreturn hash(i, 1) < triangle(k) * (1.2 + ix / 255) ? WHEEL(hash(i, floor(k))) : C2'),
  20: same(sparkle('RAW1', 'BG2')),
  21: same(sparkle('C2', 'C1')),
  22: same(sparkle('C2', 'C1', '(n / 3 * ix / 255)')),
  23: same(strobe('C1', 'C2', '24')),
  24: same(strobe('WHEEL(ms / 5000)', 'C2', '24')),
  25: same('let c = 100 + 20 * (255 - sx) + (floor(ix / 10) + 1) * 65\nlet m = mod(ms, c)\nreturn m < (floor(ix / 10) + 1) * 65 && mod(m, 65) < 18 ? RAW1 : BG2'),
  26: same(strobe('WHEEL(ms / 5000)', 'C2', 'c * ix / 256 + 24')),
  27: like('let w = 0.1 + ix / 400 * (0.5 + 0.5 * sin(ms / 900))\nreturn fract(p - ms * (sx + 20) / 250000) < w ? C1 : C2'),
  28: same(chase('C1', 'C2', 'C3')),
  29: same(chase('WHEEL(hash(floor(p - ms * (floor(sx / 4) + 1) / 65536), 4))', 'C2', 'C3')),
  30: same(chase('WHEEL(p + ms / 20000)', 'C1', 'C2')),
  31: like('let q = floor(ms / (40 + (255 - sx)))\nlet at = mod(floor(q / 6), n)\nreturn abs(i - at) < 2 && mod(q, 2) < 1 ? C2 : C1'),
  32: like('let q = floor(ms / (40 + (255 - sx)))\nlet at = mod(floor(q / 6), n)\nreturn abs(i - at) < 2 && mod(q, 2) < 1 ? C1 : i < at ? WHEEL(hash(floor(q / 6 / n), 1)) : WHEEL(hash(floor(q / 6 / n) - 1, 1))'),
  33: same(chase('C1', 'WHEEL(p + ms / 20000)', 'WHEEL(p + ms / 20000)')),
  34: same('let j = mod(i + floor(ms / (50 + 8 * (255 - sx))), 4)\nreturn !DEFPAL ? PAL(j * 80 / 256) : ix > 160 ? (mod(i + floor(ms / (50 + 8 * (255 - sx))), 3) < 1 ? C1 : mod(i + floor(ms / (50 + 8 * (255 - sx))), 3) < 2 ? C2 : C3) : j < 1 ? #ff0000 : j < 2 ? #eebb00 : j < 3 ? #00ee00 : #0077cc'),
  35: like('let k = mod(ms / (150 + (255 - sx) * 50), 10)\nlet j = mod(i, 3)\nreturn j < 1 && k < 5 ? #ff0000 : j >= 1 && j < 2 && (k >= 9 || (k >= 4 && k < 5)) ? #eecc00 : j >= 2 && k >= 5 && k < 9 ? #00ff00 : C2'),
  36: same(wipe(true, 'WHEEL(hash(floor(k), 1))', 'WHEEL(hash(floor(k - 0.5), 2))')),
  37: same('let w = 1 + floor(ix / 16)\nreturn mod(i - floor(ms / (305 - sx)), w * 2) < w ? C1 : C2'),
  38: like('let s = ms * (sx + 20) / 900000\nlet v = perlin(p * (2 + ix / 60), s * 3, 1) * perlin(p * 5 - s * 2, s, 7) * 3\nreturn (DEFPAL ? mix(#00ff66, #6020ff, perlin(p * 2, s, 3)) : PAL(p + s)) * clamp(v - 0.25)'),
  39: like('return WHEEL(hash(floor((i + ms * (sx + 10) / 4000) / (1 + floor((255 - ix) / 32))), 2))'),
  40: same(scanner(false)),
  41: same(comet('C1')),
  42: like(ripples('PAL(hash(floor(q), k + 9))')),
  43: like('let d = fract(ms * 0.0006 + hash(floor(qx * nx), 2) - (tall ? 1 - qy : p) * 0.8)\nreturn mix(C2, C1, clamp(1 - d * 6) * (hash(i, floor(ms / 900)) < ix / 255 ? 1 : 0.3))'),
  45: same('let k = floor(ms / (40 + (255 - sx)))\nreturn C1 * (1 - hash(i, k) * ix / 255 * 0.9)'),
  46: same('let d = abs(p - fract(ms * (floor(sx / 4) + 1) / 65536))\nreturn mix(C2, C1, clamp(min(d, 1 - d) * 4 / max(ix / 128, 0.02)) * -1 + 1)'),
  47: same('let d = fract(fract(ms * (floor(sx / 4) + 1) / 65536) - p)\nreturn mix(C2, C1, 1 - clamp(d / max(ix / 255, 0.01)))'),
  48: like(balls('4')),
  49: same(twinkle('C1', 'C1 * 0.35')),
  50: same('let w = 1 / n + ix / 1024\nlet a = fract(ms * (floor(sx / 4) + 1) / 65536)\nreturn fract(p - a) < w ? RAW1 : fract(p - a - 0.5) < w ? C2 : C3'),
  51: same(twinkle('C1', 'C2')),
  52: same('let a = wave((i * floor(ix / 4) - ms * sx / 512) / 256)\nlet b = wave(((n - 1 - i) * floor(ix / 4) - ms * sx / 512) / 256)\nreturn mix(mix(C2, C1, a * a), mix(C2, C3, b * b), 0.5)'),
  54: same('let w = 1 + floor(ix / 32)\nlet j = mod(floor((i - floor(ms / (50 + (255 - sx) * 2))) / w), 3)\nreturn j < 1 ? C1 : j < 2 ? C2 : C3'),
  55: same('let k = ms / (1000 + (255 - sx) * 200) * 3\nlet j = mod(floor(k), 3)\nlet front = p < fract(k)\nreturn j < 1 ? (front ? C2 : RAW1) : j < 2 ? (front ? C3 : C2) : (front ? RAW1 : C3)'),
  56: same('let k = fract(ms * (floor(sx / 8) + 1) / 65536) * 3\nreturn k < 1 ? mix(C1, C2, k) : k < 2 ? mix(C2, C3, k - 1) : mix(C3, C1, k - 2)'),
  57: like('let k = floor(ms / (200 + (255 - ix) * 12))\nlet at = hash(k, 1)\nlet on = hash(floor(ms / 45), 5) > 0.55 && fract(ms / (200 + (255 - ix) * 12)) < 0.35\nreturn on && p > at * 0.7 && p < at * 0.7 + 0.1 + hash(k, 2) * 0.5 ? C1 : C2'),
  58: like('let k = floor(ms / (700 + (255 - sx) * 12))\nlet at = floor(hash(k, 1) * n * 0.7)\nlet open = fract(ms / (700 + (255 - sx) * 12)) > 0.08\nlet gap = floor(n / (floor(ix / 8) + 2))\nreturn open && (abs(i - at) < 1 || abs(i - at - gap) < 1) ? C1 : C2'),
  59: like(comet('C1', 4)),
  60: same(scanner(true)),
  61: like('return WHEEL(hash(floor((i + ms * (sx + 10) / 2000) / 3), 4)) * (0.5 + 0.5 * hash(i, floor(ms / 90)))'),
  62: like('let w = 1 / (3 + ix / 8)\nlet s = ms * (sx + 30) / 900000\nlet a = clamp(1 - abs(p - triangle(s)) / w)\nlet b = clamp(1 - abs(p - triangle(s * 1.5 + 0.4)) / w)\nlet c = clamp(1 - abs(p - triangle(s * 0.8 + 0.7)) / w)\nreturn RAW1 * a + C2 * b + C3 * c'),
  63: like(wavePal('WHEEL')),
  64: like('let c = #000000\nfor k in 0..8 {\n  let at = 0.5 + 0.5 * sin(ms * (16 + sx) * (k + 7) / 15000000 * TAU)\n  c += WHEEL(k / 8) * clamp(1 - abs(p - at) / (0.02 + ix / 255 * 0.08))\n}\nreturn c'),
  65: same('let a = (c1x + 128) / 256 * PI\nlet d = o2 ? ms * (floor(c1x / 16) + 1) / 65536 * TAU : a\nlet along = twoD ? (qx - 0.5) * -cos(d) + (qy - 0.5) * sin(d) + 0.5 : p\nreturn PAL(along * ix / 128 + (o1 ? ms * (floor(sx / 16) + 1) / 65536 : sx / 256))'),
  66: like(`${fire}\nreturn ${heat}`),
  67: like(wavePal('PAL')),
  68: same('let s = ms / 20 / 256\nlet b = 0.625 + 0.375 * sin(ms * sx / 60000 * TAU)\nreturn PAL(s + i / 128) * fract(b - s + i * 10 / 256)'),
  69: same(noisePal('(0.0003 + sx / 400000)', '0.12')),
  70: same(noisePal('(0.0002 + sx / 200000)', '0.1')),
  71: same(noisePal('(0.0002 + sx / 250000)', '0.05')),
  72: same(noisePal('(0.0002 + sx / 300000)', '0.03')),
  73: same(noisePal('(0.0001 + sx / 300000)', '0.15')),
  74: same(twinkle('PAL(hash(i, floor(k) + 5))', '#000000')),
  75: same('let s = ms * (floor(sx / 10) + 2) / 60000 * TAU\nlet v = wave((i * 15 + sin(s) * 64) / 256 + 0.25) * 0.5 + wave((i * 23 + sin(s * 0.6) * 64) / 256) * 0.5\nreturn C1P(v) * clamp(v - 0.16 - 0.16 * sin(s))'),
  76: like('let d = fract(ms * (floor(sx / 4) + 8) / 65536 - p)\nlet trail = 0.12 + (255 - ix) / 255 * 0.75\nlet v = d < 0.05 ? 1 : clamp(1 - d / trail) * (0.35 + 0.65 * hash(i, floor(ms / 70)))\nreturn C1P(p) * v'),
  78: same('let k = ms / ((256 - sx) * 40)\nlet r = clamp(fract(k) * 256 / max(ix, 1))\nlet a = mod(floor(k), 2) < 1 ? r : 1 - r\nreturn PAL((mod(i, 2) < 1 ? 1 - a : a) * 0.94)'),
  79: like(ripples('PAL(hash(floor(q), k + 9))')),
  80: same(twinkle('PAL(hash(i, 5))', '#000000')),
  81: same(twinkle('PAL(hash(i, 5))', '#000000').replace('sin(fract(k) * PI)', '1 - fract(k)')),
  83: same('return mod(i, sx + ix + 2) < sx + 1 ? C1 : C2'),
  84: same('let j = mod(floor(i / (floor(ix / 32) + 1)), 3)\nreturn j < 1 ? RAW1 : j < 2 ? C2 : C3'),
  85: same('let z = 1 + floor(ix * n / 1024)\nlet e = 1 - sx / 255\nreturn mix(C2, C1, clamp((triangle(p * z) - e) / max(1 - e, 0.004)))'),
  86: same('let z = 1 + floor(ix * n / 1024)\nlet e = 0.9 * triangle(ms * (floor(sx / 4) + 1) / 65536)\nreturn mix(C2, C1, clamp((triangle(p * z) - e) / (1 - e)))'),
  87: same('let c = PAL(p - ms * (floor(sx / 8) + 1) / 65536)\nreturn hash(i, floor(ms / 24)) < ix / 255 / n ? (luma(C3) > 0 ? C3 : #ffffff) : c'),
  88: like('return mix(C2, C1, 1 - ix / 255 * 0.8 * perlin(ms * (0.002 + sx / 40000), 3))'),
  89: like(ripples('PAL(hash(floor(q), k + 9))')),
  90: like(ripples('PAL(hash(floor(q), k + 9))')),
  91: like(balls('4')),
  92: same('let a = 0.5 + 0.5 * sin(ms * (sx + 4) / 600000 * TAU)\nlet v = clamp(1 - abs(p - a) / (0.02 + (255 - ix) / 255 * 0.2))\nreturn mix(C2, C1, v)'),
  93: same('let a = 0.5 + 0.5 * sin(ms * (sx + 4) / 600000 * TAU)\nlet w = 0.02 + (255 - ix) / 255 * 0.2\nreturn mix(mix(C2, C3, clamp(1 - abs(1 - p - a) / w)), C1, clamp(1 - abs(p - a) / w))'),
  94: same('let a = 0.5 + 0.5 * sin(ms * (sx + 4) / 600000 * TAU)\nreturn mix(C2, WHEEL(ms / 5000), clamp(1 - abs(p - a) / (0.02 + (255 - ix) / 255 * 0.2)))'),
  95: like(balls('6')),
  97: same('let s = ms / 60000 * TAU\nlet m = floor(sx / 32)\nlet v = wave((i * (2 + 3 * m) + sin(s * 6) * 64) / 256) * 0.5 + wave((i * (1 + 2 * m) + sin(s * 7) * 64) / 256 + 0.25) * 0.5\nreturn C1P(v) * clamp(v - (0.5 - ix / 512) * wave(s * 7 / TAU))'),
  98: same('let k = min(ix, 200) / 100\nreturn k <= 1 ? (p < k ? C1 : C2) : p < k - 1 ? C2 : C1'),
  99: like(ripples('WHEEL(hash(floor(q), k + 9))')),
  100: same('let b = 60000 / (40 + floor(sx / 8))\nlet m = mod(ms, b)\nlet d = m > b / 3 ? m - b / 3 : m\nreturn mix(C2, C1, exp(-d * (0.06 + ix / 255 * 0.9) / 180))'),
  101: like('let s = ms * (0.25 + sx / 128) / 9000\nlet v = perlin(p * 5, s * 2, 1) * 0.6 + wave(p * 3 - s * 1.3) * 0.25 + wave(p * 1.7 + s) * 0.25\nreturn DEFPAL ? palette(v, #001020, #002a50, #004a78, #0a7fa0, #a0ffe8) : PAL(v)'),
  102: like('return mix(C2, C1, 1 - ix / 255 * 0.8 * perlin(ms * (0.002 + sx / 40000), i * 7.3))'),
  103: same('return hash(i, floor(ms / 24)) < ix / 255 / n ? (luma(C3) > 0 ? C3 : #ffffff) : RAW1'),
  104: like('let k = sx > 120 ? triangle(ms / 2 * (floor((sx - 120) / 2) + 1) / 65536) : sx > 60 ? 1 - clamp(ms / ((sx - 60) * 60000)) : sx > 0 ? clamp(ms / (sx * 60000)) : 1\nlet v = clamp(k * 1.6 - abs(p - 0.5) * 1.2)\nreturn DEFPAL ? palette(v, #000000, #701000, #e04808, #ffb040, #fff0c8) : PAL(v * 0.94) * v'),
  105: like('return mix(C2, C1P(p + ms / 20000), wave(p * (2 + ix / 32) + sin(ms * (sx + 8) / 400000) * 3) ** 2)'),
  106: same(twinkle('C1', 'C2')),
  107: same(noisePal('0.0003', '(0.06 + ix / 1020)')),
  108: same('return mix(C2, C1P(p + ms / 32 / 256), wave((i * floor(ix / 4) + ms * floor(sx / 16) / 24) / 256))'),
  109: like('return mix(C2, C1P(p + ms / 20000), perlin(p * (2 + ix / 32), ms * (sx + 8) / 300000) ** 1.5)'),
  110: same('let z = max(1, floor(ix * n / 1536 / 2 + 0.5)) * 2\nreturn PAL((mod(floor(p * z), 2) < 1 ? 1 - fract(p * z) : fract(p * z)) - (sx > 0 ? ms * (floor(sx / 4) + 1) / 65536 : 0))'),
  111: like('let c = C2\nfor k in 0..5 {\n  let a = 0.5 + 0.5 * sin(ms * (sx + 20) / 250000 + k * 0.4 * (1 + ix / 128))\n  if abs(p - a) < 1 / n { c = PAL(k / 5) }\n}\nreturn c'),
  112: like('let s = ms * (sx + 20) / 500000\nreturn PAL(perlin(p * 6, s, 2)) * smoothstep(0.35, 0.65, perlin(p * (3 + ix / 40), s * 2, 8))'),
  113: same('let s = sin(ms / 12000) * 6 * (sx + 20) / 128\nreturn PAL(p * (1 + ix / 64) + s)'),
  114: like(swirl2d),
  115: same('return PAL(ms * (floor(sx / 8) + 1) / 65536 + triangle(i / 16) + i * 3 / 256)'),
  116: like('let k = floor(ms / (400 + hash(floor(ms / 900), 1) * 1500))\nreturn mix(hsv(hash(k, 1), 0.35, 1), #a0c0ff, 0.5) * (0.35 + 0.65 * hash(k, 2)) * (0.9 + 0.1 * hash(floor(ms / 60), 3))'),
  117: same('let k = ms / (50 + (255 - sx) * 15) * max(ix, 8) / 255 + hash(i, 9)\nreturn mix(WHEEL(hash(i, floor(k))), WHEEL(hash(i, floor(k) + 1)), fract(k))'),
  121: like(blobs), 124: like(field2d), 125: like(field2d), 126: like(swirl2d), 127: like(field2d),
  132: like(level('volume')), 133: like('return PAL(sin(p * 9 + ms / 900) * 0.3 + sin(p * 5 - ms / 700) * 0.3 + 0.5) * clamp(volume * 1.5)'),
  129: like('return C1P(p) * band(fract(abs(p - 0.5) * 2)) * 1.3'),
  135: like('let d = abs(p - 0.5) * 2\nreturn d < volume ? PAL(d * 0.5 + ms / 9000) : C2'),
  136: like('return p < volume ? PAL(perlin(i * 0.2, ms / 900)) : C2'),
  139: like(bands), 140: like('return PAL(band(p) * 0.94) * band(p)'),
  141: like('return hash(i, floor(ms / 60)) < 0.2 ? PAL(band(0.3)) * volume * 1.4 : C2'),
  143: like(`${fire.replace('+ 0.1)', '* (0.3 + volume))')}\nreturn ${heat}`),
  146: like('let s = ms * (sx + 16) / 100000\nreturn PAL(perlin(qx * (1 + ix / 40), qy * (1 + ix / 40), s) * 1.4)'),
  147: like(noisePal('(0.0002 + sx / 300000)', '0.05')),
  149: like(`${fire}\nreturn ${heat}`),
  150: like(field2d),
  153: like(`${rainCols}#1bff1b * clamp(1 - (1 - d) * 3) * on`),
  154: like(blobs),
  155: like('return PAL(p) * band(p)'),
  156: like(level('volume').replace('p < v', 'abs(p - 0.5) * 2 < v')),
  157: like(level('volume').replace('p < v', 'abs(p - 0.5) * 2 < v')),
  158: like(level('volume').replace('p < v', 'abs(p - 0.5) * 2 < v')),
  159: like('return rgb(bass, mid, treble) * clamp(1.4 - abs(p - 0.5) * 2)'),
  164: like(swirl2d), 166: like(swirl2d),
  168: like(swirl2d), 173: like('return PAL(qx * (1 + ix / 64) + ms * (sx + 8) / 900000) * (fract(qx * 4) < 0.5 ? 1 : 0.45) * (fract(qy * 4) < 0.5 ? 1 : 0.45)'),
  174: like('let s = ms * (sx + 16) / 400000\nlet v = perlin(qx * 3 + s, qy * 1.2, s * 2)\nreturn (DEFPAL ? palette(v * 1.2, #000800, #00a040, #20ff90, #4060ff) : PAL(v)) * clamp(1.6 * v - abs(qy - 0.5))'),
  179: like('return WHEEL(p * (1 + ix / 64) + sin(p * 6 + ms * (sx + 8) / 60000) * 0.2 - ms * (sx + 8) / 600000)'),
  180: like(field2d), 183: like(swirl2d),
  184: like('return WHEEL(p + ms * (sx + 8) / 600000) * (0.3 + 0.7 * wave(p * (1 + ix / 32) - ms * (sx + 8) / 200000))'),
  188: like(`${fire}\nreturn ${heat}`),
  189: like(ripples('PAL(hash(floor(q), k + 9))')),
  190: like(swirl2d), 191: like(field2d), 201: like(blobs),
  213: like(`${fire}\nreturn ${heat}`),
  217: like(swirl2d),
  218: like('let s = ms * (sx + 8) / 900000\nreturn PAL(perlin(p * 2, s, 4) * 1.6) * clamp(0.25 + perlin(p * (2 + ix / 50), s * 2, 9) * 1.2)'),
  222: same(twinkle('C1', 'C2')),
};
// No counterpart: the preset's own colors, moving.
const FALLBACK = 'return PAL(p + ms * (sx + 8) / 900000)';
// Effects WLED draws with a palette of their own when "Default" is picked.
const DEFAULT_PALETTE: Record<number, number> = {
  63: 11, 66: 35, 67: 26, 75: 9, 79: 11, 80: 6, 104: 35, 112: 9, 114: 11, 115: 11, 146: 11, 179: 11,
};

// ---- Palettes -------------------------------------------------------------------------------

const hex = (r: number, g: number, b: number) =>
  '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

/** One of WLED's palette<N>.json files as 16 colors: [position, "rrggbb", ...] or [position, r, g, b, ...]. */
export function wledCustomPalette(input: unknown): string[] | null {
  let j: any = input;
  if (typeof input === 'string') { try { j = JSON.parse(input); } catch { return null; } }
  const a: any[] = Array.isArray(j?.palette) ? j.palette : [];
  const stops: [number, number, number, number][] = [];
  if (typeof a[1] === 'string') {
    for (let i = 0; i + 1 < a.length; i += 2) {
      const m = /([0-9a-f]{6})$/i.exec(String(a[i + 1]));
      const v = m ? parseInt(m[1], 16) : NaN;
      if (num(a[i]) !== undefined && !Number.isNaN(v)) stops.push([a[i], v >> 16, (v >> 8) & 255, v & 255]);
    }
  } else {
    for (let i = 0; i + 3 < a.length; i += 4) {
      if ([0, 1, 2, 3].every((k) => num(a[i + k]) !== undefined)) stops.push([a[i], a[i + 1], a[i + 2], a[i + 3]]);
    }
  }
  if (stops.length < 2) return null;
  stops.sort((x, y) => x[0] - y[0]);
  return Array.from({ length: 16 }, (_, k) => {
    const at = (k * 255) / 15;
    const hi = stops.findIndex((s) => s[0] >= at);
    const b = stops[hi < 0 ? stops.length - 1 : hi], s0 = stops[hi < 0 ? stops.length - 1 : Math.max(0, hi - 1)];
    const q = b[0] === s0[0] ? 0 : Math.max(0, (at - s0[0]) / (b[0] - s0[0]));
    return hex(s0[1] + (b[1] - s0[1]) * q, s0[2] + (b[2] - s0[2]) * q, s0[3] + (b[3] - s0[3]) * q);
  });
}

/** The palette's colors as ChromaScript names (C1..) or hex, evenly spread; null = "Default". */
function paletteStops(pal: number, custom: unknown[]): string[] | null {
  if (pal === 2) return ['RAW1'];
  if (pal === 3) return ['RAW1', 'RAW1', 'C2', 'C2'];
  if (pal === 4) return ['C3', 'C2', 'RAW1'];
  if (pal === 5) return ['RAW1', 'RAW1', 'RAW1', 'RAW1', 'RAW1', 'C2', 'C2', 'C2', 'C2', 'C2', 'C3', 'C3', 'C3', 'C3', 'C3', 'RAW1'];
  if (pal === 1) return WLED_PALETTES[11 - FIRST_FIXED_PALETTE].split(' ').map((c) => `#${c}`); // random: a rainbow
  const fixed = WLED_PALETTES[pal - FIRST_FIXED_PALETTE];
  if (fixed) return fixed.split(' ').map((c) => `#${c}`);
  // Custom palettes count down: from 200 (0.16 on) or 255 (before).
  for (const top of [255, 200]) {
    const c = custom[top - pal];
    const got = c ? wledCustomPalette(c) : null;
    if (got) return got;
  }
  return null;
}

/** `fn name(v)`: the stops blended in a loop, in groups because palette() takes at most 8 colors. */
function paletteFn(name: string, stops: string[]): string {
  if (stops.length === 1) return `fn ${name}(v) { return ${stops[0]} }`;
  const loop = [...stops, stops[0]];
  const groups: string[] = [];
  let expr = '';
  for (let at = 0; at < stops.length; at += 7) {
    const g = loop.slice(at, at + 8);
    const call = `palette((q - ${at}) / ${g.length - 1}, ${g.join(', ')})`;
    groups.push(at + 7 < stops.length ? `q < ${at + 7} ? ${call} : ` : call);
  }
  expr = groups.join('\n    ');
  return `fn ${name}(v) {\n  let q = fract(v) * ${stops.length}\n  return ${expr}\n}`;
}

// ---- Segments -------------------------------------------------------------------------------

function kelvin(k: number): string {
  const t = Math.max(10, Math.min(400, k / 100));
  const r = t <= 66 ? 255 : 329.7 * (t - 60) ** -0.1332;
  const g = t <= 66 ? 99.47 * Math.log(t) - 161.12 : 288.12 * (t - 60) ** -0.0755;
  const b = t >= 66 ? 255 : t <= 19 ? 0 : 138.52 * Math.log(t - 10) - 305.04;
  return hex(r, g, b);
}
/** A WLED color: [r,g,b(,w)], "RRGGBB", "WWRRGGBB", {r,g,b,w} or Kelvin. The white channel is added in. */
function color(c: any, def: string): string {
  let v: number[] | null = null;
  if (Array.isArray(c) && c.length >= 3) v = c.map((x) => num(x) ?? 0);
  else if (typeof c === 'string') {
    const m = /^#?([0-9a-f]{2})?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(c);
    if (m) v = [m[2], m[3], m[4], m[1] ?? '0'].map((x) => parseInt(x, 16));
  } else if (typeof c === 'number') return c > 0 ? kelvin(c) : '#000000';
  else if (c && typeof c === 'object') v = [c.r, c.g, c.b, c.w].map((x) => num(x) ?? 0);
  if (!v) return def;
  const w = v[3] ?? 0;
  return hex(v[0] + w, v[1] + w, v[2] + w);
}

interface Ctx { opts: WledPresetOptions; custom: unknown[]; is2d: boolean; W: number; H: number; coarse?: boolean }

const isShown = (s: Obj) => s && typeof s === 'object' && s.stop !== 0 && s.on !== false && num(s.bri) !== 0;

/** One segment as ChromaScript: its function, and where the pixel block calls it. */
function segmentScript(s: Obj, k: number, solo: boolean, level: number, ctx: Ctx) {
  const { W, H, is2d } = ctx;
  const fx = byte(s.fx, 0);
  const entry = EFFECTS[fx];
  let body = entry?.body ?? FALLBACK;
  const x0 = num(s.start) ?? 0, x1 = Math.min(W, num(s.stop) ?? W);
  const y0 = is2d ? num(s.startY) ?? 0 : 0, y1 = is2d ? Math.min(H, num(s.stopY) ?? H) : 1;
  const colors = [color(s.col?.[0], '#ffa000'), color(s.col?.[1], '#000000'), color(s.col?.[2], '#000000')];

  let pal = byte(s.pal, 0);
  const picked = pal !== 0;
  if (!picked && DEFAULT_PALETTE[fx]) pal = DEFAULT_PALETTE[fx];
  let stops = paletteStops(pal, ctx.custom) ?? paletteStops(6, [])!;
  if (ctx.coarse && stops.length === 16) stops = stops.filter((_, k) => k % 2 === 0);

  const pfn = `pal${k}`;
  // Color 1 follows the palette, spread along the segment, once one is picked.
  const sub = (t: string) => t
    .replace(/\bRAW1\b/g, solo ? 'color1' : colors[0])
    .replace(/\bC2\b/g, solo ? 'color2' : colors[1])
    .replace(/\bC3\b/g, solo ? 'color3' : colors[2])
    .replace(/\bPAL\(/g, `${pfn}(`);
  body = body
    .replace(/\bWHEEL\(/g, picked ? 'PAL(' : 'rainbow(')
    .replace(/\bC1P\(/g, 'PAL(')
    .replace(/\bBG2\b/g, picked ? 'PAL(p)' : 'C2')
    .replace(/\bDEFPAL\b/g, picked ? 'false' : 'true')
    .replace(/\bC1\b/g, picked ? 'PAL(p)' : 'RAW1');
  const constants: Record<string, string> = {
    c1x: String(byte(s.c1, 128)), o1: s.o1 ? 'true' : 'false', o2: s.o2 ? 'true' : 'false',
    twoD: is2d ? 'true' : 'false', tall: is2d ? 'true' : 'false',
    ...(solo ? { sx: 'speed', ix: 'intensity' } : { sx: String(byte(s.sx, 128)), ix: String(byte(s.ix, 128)) }),
  };
  for (const [name, v] of Object.entries(constants)) body = body.replace(new RegExp(`\\b${name}\\b`, 'g'), v);
  body = sub(body);

  // Geometry: fractions of the display, so the pattern fits a strip of any length.
  const pre: string[] = [];
  const whole = x0 <= 0 && x1 >= W && y0 <= 0 && y1 >= H;
  const fa = f(x0 / W), fb = f(x1 / W), fc = f(y0 / H), fd = f(y1 / H);
  const mirror = !!s.mi, rev = !!s.rev;
  if (is2d) {
    pre.push(`let qx0 = ${whole ? '(px + 0.5) / width' : `((px + 0.5) / width - ${fa}) / ${f((x1 - x0) / W)}`}`);
    pre.push(`let qy0 = ${whole ? '(py + 0.5) / height' : `((py + 0.5) / height - ${fc}) / ${f((y1 - y0) / H)}`}`);
    pre.push(`let qx1 = ${mirror ? '1 - abs(qx0 * 2 - 1)' : 'qx0'}`);
    pre.push(`let qy1 = ${s.mY ? '1 - abs(qy0 * 2 - 1)' : 'qy0'}`);
    pre.push(`let qx2 = ${rev ? '1 - qx1' : 'qx1'}`, `let qy2 = ${s.rY ? '1 - qy1' : 'qy1'}`);
    pre.push(`let qx = ${s.tp ? 'qy2' : 'qx2'}`, `let qy = ${s.tp ? 'qx2' : 'qy2'}`);
    const nx = `max(1, round(width * ${f((x1 - x0) / W)}))`, ny = `max(1, round(height * ${f((y1 - y0) / H)}))`;
    pre.push(`let nx = ${s.tp ? ny : nx}`, `let ny = ${s.tp ? nx : ny}`);
    const m12 = num(s.m12) ?? 0;
    if (m12 === 1) pre.push('let n = ny', 'let i = floor((1 - qy) * ny)');
    else if (m12 === 2) pre.push('let n = length(vec2(nx, ny))', 'let i = floor(length(vec2(qx * nx, qy * ny)))');
    else if (m12 === 3) pre.push('let n = max(nx, ny)', 'let i = floor(max(qx * nx, qy * ny))');
    else pre.push('let n = nx * ny', 'let i = floor(qy * ny) * nx + floor(qx * nx)');
  } else {
    const len = `max(1, round(count * ${f((x1 - x0) / W)}))`;
    const grp = Math.max(1, num(s.grp) ?? 1), spc = Math.max(0, num(s.spc) ?? 0), of = num(s.of) ?? 0;
    pre.push(`let len = ${whole ? 'count' : len}`);
    let raw = whole ? 'index' : `(index - round(count * ${fa}))`;
    if (of) raw = `mod(${raw} - ${Math.round(of)}, len)`;
    pre.push(`let raw = ${rev ? `len - 1 - ${raw}` : raw}`);
    pre.push(`let half = ${mirror ? 'min(raw, len - 1 - raw)' : 'raw'}`);
    if (spc) pre.push(`if mod(half, ${grp + spc}) >= ${grp} { return #000000 }`);
    pre.push(`let n = ceil(len / ${grp + spc}${mirror ? ' / 2' : ''})`, `let i = floor(half / ${grp + spc})`);
    pre.push('let nx = n', 'let qx = (i + 0.5) / n', 'let qy = 0.5');
  }
  pre.push('let p = (i + 0.5) / n', 'let ms = t * 1000');

  const needsPal = body.includes(`${pfn}(`);
  const palText = needsPal ? sub(paletteFn(pfn, stops)) + '\n\n' : '';
  // Only the lets the effect uses: the code is meant to be read and edited.
  let kept = pre;
  for (let changed = true; changed;) {
    const text = kept.join('\n') + '\n' + body;
    const next = kept.filter((l) => {
      const m = /^let (\w+) =/.exec(l);
      return !m || (text.match(new RegExp(`\\b${m[1]}\\b`, 'g')) ?? []).length > 1;
    });
    changed = next.length !== kept.length;
    kept = next;
  }
  const lines = [...kept, ...body.split('\n')].map((l) => `  ${l}`).join('\n');
  const fn = `${palText}// ${WLED_EFFECTS[fx] || `Effect ${fx}`}\nfn seg${k}() {\n${lines}\n}`;
  const dim = level * ((num(s.bri) ?? 255) / 255) ** (1 / (ctx.opts.gamma || 1));
  const call = dim < 0.995 ? `seg${k}() * ${f(dim)}` : `seg${k}()`;
  const inside = whole ? '' : is2d
    ? `px >= round(width * ${fa}) && px < round(width * ${fb}) && py >= round(height * ${fc}) && py < round(height * ${fd})`
    : `index >= round(count * ${fa}) && index < round(count * ${fb})`;
  const match: 'same' | 'similar' | 'colors' = !entry ? 'colors' : entry.same ? 'same' : 'similar';
  return { fn, call, inside, colors, match, effect: WLED_EFFECTS[fx] || `Effect ${fx}`, sx: byte(s.sx, 128), ix: byte(s.ix, 128) };
}

const MATCH_ORDER = ['same', 'similar', 'colors'] as const;

function presetPattern(name: string, shown: Obj[], level: number, ctx: Ctx) {
  const solo = shown.length === 1;
  const segs = shown.map((s, k) => segmentScript(s, k + 1, solo, level, ctx));
  const fns = segs.map((s) => s.fn).join('\n\n');
  let pixel: string;
  if (solo && !segs[0].inside) pixel = `pixel { return ${segs[0].call} }`;
  else pixel = ['pixel {', '  let c = #000000', ...segs.map((s) => (s.inside ? `  if ${s.inside} { c = ${s.call} }` : `  c = ${s.call}`)), '  return c', '}'].join('\n');
  const params: string[] = [];
  if (solo) {
    const s = segs[0], uses = (w: string) => new RegExp(`\\b${w}\\b`).test(fns);
    if (uses('speed')) params.push(`param speed = ${s.sx} in 0..255`);
    if (uses('intensity')) params.push(`param intensity = ${s.ix} in 0..255`);
    for (const k of [1, 2, 3]) if (uses(`color${k}`)) params.push(`param color${k} = ${s.colors[k - 1]} "Color ${k}"`);
  }
  const title = cleanNodeName(name);
  const src = [`${title ? `name ${JSON.stringify(title)}\n` : ''}// From WLED: ${[...new Set(segs.map((s) => s.effect))].join(', ')}`,
    params.join('\n'), fns, pixel].filter(Boolean).join('\n\n') + '\n';
  return { src, effects: segs.map((s) => s.effect), match: MATCH_ORDER[Math.max(...segs.map((s) => MATCH_ORDER.indexOf(s.match)))] };
}

/** A ChromaScript program as a one-node pattern, its controls on the Interact page. */
function scriptPattern(name: string, src: string): SerializedPattern {
  const p: Record<string, any> = {};
  for (const [k, v] of Object.entries(scriptNodeValues(src))) if (!(v === 0 && /^p\d$/.test(k)) && !(v === '#ffffff' && /^c\d$/.test(k))) p[k] = v;
  // A slot whose value happens to be the operator's default is still one of the controls.
  const x: Record<string, number> = {};
  scriptParams(src).filter((q) => q.interactive).slice(0, 6).forEach((q, i) => { x[q.slot] = i; });
  return { nodes: [{ t: 'script', o: 1, p, ...(Object.keys(x).length ? { x } : {}) }], meta: { output: 1, name } } as SerializedPattern;
}

// ---- The file -------------------------------------------------------------------------------

/** Is this WLED's presets.json? (An object keyed by preset number; "0" is always there and empty.) */
export function isWledPresets(j: any): boolean {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
  const keys = Object.keys(j);
  return keys.length > 0 && keys.every((k) => /^\d+$/.test(k) && +k <= 255 && j[k] && typeof j[k] === 'object' && !Array.isArray(j[k]));
}

/** WLED's presets.json (text or object) → patterns, playlists and "off" presets. Throws if it isn't one. */
export function wledPresetsToChromaBay(input: unknown, opts: WledPresetOptions = {}): WledPresets {
  let j: any = input;
  if (typeof input === 'string') { try { j = JSON.parse(input); } catch { throw new Error("That file isn't JSON. Use WLED's presets.json."); } }
  if (!isWledPresets(j)) throw new Error("That doesn't look like WLED's presets.json.");
  const out: WledPresets = { patterns: [], playlists: [], off: [], skipped: [], trimmed: [] };
  const all = Object.keys(j).map(Number).filter((id) => id > 0 && Object.keys(j[id]).length).sort((a, b) => a - b);

  const segsOf = (pr: Obj): Obj[] => (Array.isArray(pr.seg) ? pr.seg : pr.seg && typeof pr.seg === 'object' ? [pr.seg] : []);
  const looks: { id: number; name: string; pr: Obj; shown: Obj[] }[] = [];
  const used = new Set<string>();
  for (const id of all) {
    const pr: Obj = j[id];
    let name = (typeof pr.n === 'string' && pr.n.trim()) || `WLED preset ${id}`;
    if (used.has(name)) { let k = 2; while (used.has(`${name} ${k}`)) k++; name = `${name} ${k}`; }
    if (pr.playlist && typeof pr.playlist === 'object') {
      const pl = pr.playlist, first = (v: any) => (Array.isArray(v) ? v : [v]).map(num).filter((x): x is number => x !== undefined);
      const mean = (a: number[], def: number) => (a.length ? a.reduce((q, x) => q + x, 0) / a.length : def);
      out.playlists.push({ id, name, presets: first(pl.ps), seconds: Math.max(1, Math.round(mean(first(pl.dur).filter((d) => d > 0), 100) / 10)), fade: mean(first(pl.transition), 7) / 10 });
      continue;
    }
    if (pr.on === false || num(pr.bri) === 0 || (typeof pr.win === 'string' && /(^|&)T=0(&|$)/.test(pr.win))) { out.off.push(id); continue; }
    const shown = segsOf(pr).filter(isShown);
    // A look says what to draw; without an effect or a color it's a command ("next", "brighter").
    if (!shown.some((s) => typeof s.fx === 'number' || s.col)) { out.skipped.push(name); continue; }
    used.add(name);
    looks.push({ id, name, pr, shown });
  }
  if (!looks.length) return out;

  const extent = (key: string) => Math.max(0, ...looks.flatMap((l) => l.shown.map((s) => num(s[key]) ?? 0)));
  const H = opts.height ?? Math.max(1, extent('stopY'));
  const is2d = H > 1;
  const W = is2d ? opts.width ?? Math.max(1, extent('stop')) : Math.max(1, opts.total ?? extent('stop'));
  const ctx: Ctx = { opts, custom: opts.palettes ?? [], is2d, W, H };
  const bris = looks.map((l) => num(l.pr.bri)).filter((b): b is number => b !== undefined);
  if (bris.length) out.brightness = Math.max(...bris);

  for (const { id, name, pr, shown } of looks) {
    const level = out.brightness ? ((num(pr.bri) ?? out.brightness) / out.brightness) ** (1 / (opts.gamma || 1)) : 1;
    // Segments past the end of the display draw nothing. A program too big for the board (many
    // segments, each with a palette) gets coarser palettes, then keeps as many segments as fit.
    let use = shown.filter((s) => (num(s.start) ?? 0) < W && (!is2d || (num(s.startY) ?? 0) < H));
    if (!use.length) { out.skipped.push(name); continue; }
    let made = presetPattern(name, use, level, ctx);
    let ok = compileScript(made.src).ok;
    const coarse = { ...ctx, coarse: true };
    if (!ok) {
      made = presetPattern(name, use, level, coarse);
      ok = compileScript(made.src).ok;
    }
    const all = use.length;
    while (!ok && use.length > 1) {
      use = use.slice(0, -1);
      made = presetPattern(name, use, level, coarse);
      ok = compileScript(made.src).ok;
    }
    if (ok && use.length < all) out.trimmed.push(name);
    if (!ok) { out.skipped.push(name); continue; }
    out.patterns.push({ id, pattern: scriptPattern(name, made.src), effects: made.effects, match: made.match });
  }
  return out;
}

/** What to know about imported presets, in words a person can act on. */
export function wledPresetWarnings(r: WledPresets): string[] {
  const w: string[] = [];
  const list = (names: string[]) => names.slice(0, 5).map((n) => `“${n}”`).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');
  const colors = r.patterns.filter((p) => p.match === 'colors');
  if (colors.length) w.push(`${list(colors.map((p) => p.pattern.meta.name ?? ''))}: ChromaBay has no version of ${[...new Set(colors.flatMap((p) => p.effects))].slice(0, 4).join(', ')}, so only the colors came over in full.`);
  if (r.trimmed.length) w.push(`${list(r.trimmed)}: too many segments for one pattern, so the last ones were left out.`);
  if (r.skipped.length) w.push(`Not a look, so not imported: ${list(r.skipped)}.`);
  return w;
}
