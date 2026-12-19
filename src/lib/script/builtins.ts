// Every built-in name in ChromaScript, with its documentation. The compiler takes argument
// counts and defaults from here and the editor builds autocomplete, hover help and the
// reference panel from it, so the two can't drift apart (script.test.ts checks every entry is
// implemented).

export type ValType = 'num' | 'vec2' | 'color' | 'tex' | 'any' | 'array' | 'void';

export interface ArgDoc { name: string; def?: number; type?: ValType; doc?: string }

export interface BuiltinDoc {
  name: string;
  kind: 'variable' | 'function' | 'texture' | 'method' | 'constant' | 'keyword';
  category: string;
  args?: ArgDoc[];
  /** Fewest arguments a call needs (defaults to the count of args without a default). */
  minArgs?: number;
  returns?: ValType;
  doc: string;
  example?: string;
}

const n = (name: string, def?: number, doc?: string): ArgDoc => ({ name, def, type: 'num', doc });
const tx = (name = 'texture'): ArgDoc => ({ name, type: 'tex', doc: 'Another texture, e.g. noise(3) or in2' });

export const CATEGORIES = [
  'Language', 'Pixel', 'Time & display', 'Math', 'Shaping', 'Noise & random', 'Color', 'Vectors',
  'Arrays', 'Textures: sources', 'Textures: geometry', 'Textures: color', 'Textures: blend',
  'Textures: modulate', 'Audio', 'Motion', 'Clock',
];

export const BUILTINS: BuiltinDoc[] = [
  // ── Language ────────────────────────────────────────────────────────────
  { name: 'param', kind: 'keyword', category: 'Language', doc: 'Declares a control on the node, also on the Interact page unless marked private. The default picks the kind: a number is a slider, true/false a toggle, a #color a color picker, "B" in choice("A", "B") a menu. Sliders take an optional range, every param an optional label. The default is the live value: moving the control rewrites it in the code.', example: 'param speed = 0.5 in 0..2 "Speed"\nparam tint = #ff8800\nparam mirror = false\nparam style = "Rings" in choice("Waves", "Rings")\nprivate param seed = 7 in 0..100' },
  { name: 'name', kind: 'keyword', category: 'Language', doc: 'Names the node: the name shows on the node and in the editor, and is what it is saved as in My nodes (Add Node). Optional; one per node.', example: 'name "Lava lamp"' },
  { name: 'private', kind: 'keyword', category: 'Language', doc: 'Written in front of a param: keeps it off the Interact page (it stays on the node). Without it a param is interactive. The 🖐️ button adds or removes it.', example: 'private param seed = 7 in 0..100 "Seed"' },
  { name: 'var', kind: 'keyword', category: 'Language', doc: 'A top-level variable that keeps its value from frame to frame (state). Set once when the code loads. `var name = array(n)` makes an array.', example: 'var pos = 0\nframe { pos = fract(pos + dt * 0.2) }' },
  { name: 'let', kind: 'keyword', category: 'Language', doc: 'Names a value. Inside a block it is a local variable. At the top level it is a named formula, worked out wherever it is used (so it may use x, y and other per-pixel values).', example: 'let wobble = sin(t * 2) * 0.1' },
  { name: 'fn', kind: 'keyword', category: 'Language', doc: 'Defines a function. Calls are inlined by the compiler, so functions cost nothing at run time (no recursion). A function can take and return numbers, vec2s, colors and textures.', example: 'fn ring(r, width) {\n  return 1 - smoothstep(0, width, abs(dist - r))\n}' },
  { name: 'pixel', kind: 'keyword', category: 'Language', doc: 'The block that runs for every pixel and returns its color (a color, a number for gray, or a texture).', example: 'pixel {\n  return hsv(x + t * 0.1, 1, 1)\n}' },
  { name: 'frame', kind: 'keyword', category: 'Language', doc: 'A block that runs once per frame, before the pixels: update `var` state here.', example: 'var phase = 0\nframe { phase += dt * speed }' },
  { name: 'if', kind: 'keyword', category: 'Language', doc: 'Runs a block when a condition is not zero.', example: 'if x > 0.5 { return #ff0000 } else { return #0000ff }' },
  { name: 'for', kind: 'keyword', category: 'Language', doc: 'Counts from the first number up to (not including) the second.', example: 'for k in 0..5 { total += k }' },
  { name: 'while', kind: 'keyword', category: 'Language', doc: 'Repeats while a condition is not zero. Every block has a step budget, so a loop that never ends just stops (and the editor says so).' },
  { name: 'return', kind: 'keyword', category: 'Language', doc: 'Gives a function its value; in pixel, sets the pixel color and finishes the pixel.' },
  { name: 'break', kind: 'keyword', category: 'Language', doc: 'Leaves the innermost loop.' },
  { name: 'continue', kind: 'keyword', category: 'Language', doc: 'Skips to the next turn of the innermost loop.' },
  { name: 'choice', kind: 'keyword', category: 'Language', doc: 'A param with a menu of options; write the default before it ("Rings" in choice(...)), or leave it out for the first. Its value is the option number (0, 1, …); compare it with an option name: `style == "Rings"`.', example: 'param style = "Rings" in choice("Waves", "Rings")\npixel { return style == "Rings" ? gray(wave(dist * 4)) : gray(wave(x)) }' },

  // ── Pixel ───────────────────────────────────────────────────────────────
  { name: 'x', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Pixel position across the display, 0 at the left edge to 1 at the right.' },
  { name: 'y', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Pixel position down the display, 0 at the top to 1 at the bottom. A one-row strip is 0.5.' },
  { name: 'u', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Centered, aspect-correct x: -1..1 across the longer side, so circles stay round on any display.' },
  { name: 'v', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Centered, aspect-correct y, in the same units as u (0 on a one-row strip).' },
  { name: 'st', kind: 'variable', category: 'Pixel', returns: 'vec2', doc: 'Texture coordinates of this pixel: u and v mapped to 0..1. Textures are sampled here by default.' },
  { name: 'dist', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Distance from the center, in u/v units (1 = the middle of the longer edge).' },
  { name: 'angle', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Angle around the center, 0..1 (one full turn), starting to the right and turning clockwise.' },
  { name: 'index', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Pixel number, 0 to count - 1, row by row.' },
  { name: 'px', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Pixel column, 0 to width - 1.' },
  { name: 'py', kind: 'variable', category: 'Pixel', returns: 'num', doc: 'Pixel row, 0 to height - 1.' },
  { name: 'in1', kind: 'texture', category: 'Pixel', returns: 'tex', doc: 'The picture on the node\'s first input, as a texture. Use it as a color, or transform it: in1.scrollX(t * 0.1).' },
  { name: 'in2', kind: 'texture', category: 'Pixel', returns: 'tex', doc: 'The picture on the node\'s second input, as a texture.' },
  { name: 'prev', kind: 'texture', category: 'Pixel', returns: 'tex', doc: 'This node\'s own output from the previous frame (feedback), like hydra\'s src(o0).', example: 'osc(20, 0.1).mask(shape(4, 0.2)).add(prev.scale(1.02).mult(solid(0.9, 0.9, 0.9)))' },

  // ── Time & display ──────────────────────────────────────────────────────
  { name: 't', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'Time in seconds, shared by every synced device.' },
  { name: 'time', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'Same as t (hydra spelling). Called as time(interval) it is Pixelblaze\'s sawtooth: see time().' },
  { name: 'dt', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'Seconds since the last frame. Multiply speeds by dt in frame { } so motion is the same at any frame rate.' },
  { name: 'width', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'Display width in pixels.' },
  { name: 'height', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'Display height in pixels (1 for a strip).' },
  { name: 'count', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'Number of pixels (width × height).' },
  { name: 'frames', kind: 'variable', category: 'Time & display', returns: 'num', doc: 'How many frames have run since the code loaded.' },

  // ── Math ────────────────────────────────────────────────────────────────
  { name: 'PI', kind: 'constant', category: 'Math', returns: 'num', doc: 'π, 3.14159…' },
  { name: 'TAU', kind: 'constant', category: 'Math', returns: 'num', doc: '2π, one full turn in radians.' },
  { name: 'sin', kind: 'function', category: 'Math', args: [n('a')], returns: 'any', doc: 'Sine of an angle in radians (-1..1). Works on numbers, vec2s and colors (per component), like most math functions.' },
  { name: 'cos', kind: 'function', category: 'Math', args: [n('a')], returns: 'any', doc: 'Cosine of an angle in radians.' },
  { name: 'tan', kind: 'function', category: 'Math', args: [n('a')], returns: 'any', doc: 'Tangent of an angle in radians.' },
  { name: 'asin', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Arc sine, in radians.' },
  { name: 'acos', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Arc cosine, in radians.' },
  { name: 'atan', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Arc tangent, in radians.' },
  { name: 'atan2', kind: 'function', category: 'Math', args: [n('y'), n('x')], returns: 'num', doc: 'Angle of the point (x, y) in radians, -π..π.' },
  { name: 'abs', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Absolute value.' },
  { name: 'sign', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: '-1, 0 or 1.' },
  { name: 'floor', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Rounds down.' },
  { name: 'ceil', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Rounds up.' },
  { name: 'round', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Rounds to the nearest whole number.' },
  { name: 'fract', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'The part after the decimal point (always 0..1): fract(2.3) is 0.3, fract(-0.25) is 0.75.' },
  { name: 'sqrt', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Square root (0 for negative numbers).' },
  { name: 'pow', kind: 'function', category: 'Math', args: [n('base'), n('exponent')], returns: 'any', doc: 'base to the power exponent (also written base ** exponent).' },
  { name: 'exp', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'e to the power v.' },
  { name: 'log', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Natural logarithm.' },
  { name: 'log2', kind: 'function', category: 'Math', args: [n('v')], returns: 'any', doc: 'Base-2 logarithm.' },
  { name: 'min', kind: 'function', category: 'Math', args: [n('a'), n('b')], returns: 'any', doc: 'The smaller of a and b (per component).' },
  { name: 'max', kind: 'function', category: 'Math', args: [n('a'), n('b')], returns: 'any', doc: 'The larger of a and b (per component).' },
  { name: 'mod', kind: 'function', category: 'Math', args: [n('a'), n('b')], returns: 'any', doc: 'Remainder that is never negative for a positive b (also written a % b).' },
  { name: 'clamp', kind: 'function', category: 'Math', args: [n('v'), n('lo', 0), n('hi', 1)], minArgs: 1, returns: 'any', doc: 'Keeps v between lo and hi (0 and 1 if left out).' },
  { name: 'mix', kind: 'function', category: 'Math', args: [{ name: 'a', type: 'any' }, { name: 'b', type: 'any' }, n('amount')], returns: 'any', doc: 'Blends from a (amount 0) to b (amount 1). Works on numbers, vec2s and colors; textures mix as their color at this pixel, e.g. mix(in1, in2, x).', example: 'mix(#ff0000, #0000ff, x)' },
  { name: 'map', kind: 'function', category: 'Math', args: [n('v'), n('inLo'), n('inHi'), n('outLo'), n('outHi')], returns: 'num', doc: 'Re-scales v from the range inLo..inHi to outLo..outHi (not clamped).' },

  // ── Shaping ─────────────────────────────────────────────────────────────
  { name: 'wave', kind: 'function', category: 'Shaping', args: [n('v')], returns: 'any', doc: 'A smooth 0..1 wave with period 1 (Pixelblaze): (1 + sin(v·2π)) / 2.' },
  { name: 'triangle', kind: 'function', category: 'Shaping', args: [n('v')], returns: 'any', doc: 'A 0→1→0 triangle wave with period 1.' },
  { name: 'square', kind: 'function', category: 'Shaping', args: [n('v'), n('duty', 0.5)], minArgs: 1, returns: 'num', doc: '1 for the first `duty` of each period of 1, else 0.' },
  { name: 'step', kind: 'function', category: 'Shaping', args: [n('edge'), n('v')], returns: 'any', doc: '0 below edge, 1 at or above it.' },
  { name: 'smoothstep', kind: 'function', category: 'Shaping', args: [n('lo'), n('hi'), n('v')], returns: 'any', doc: 'A smooth 0→1 ramp as v goes from lo to hi.' },
  { name: 'ramp', kind: 'function', category: 'Shaping', args: [n('seconds', 1)], minArgs: 0, returns: 'num', doc: 'A sawtooth that climbs 0→1 every `seconds` seconds.' },
  { name: 'time', kind: 'function', category: 'Shaping', args: [n('interval')], returns: 'num', doc: 'Pixelblaze\'s time(): a 0→1 sawtooth that repeats every 65.536 × interval seconds.' },
  { name: 'pulse', kind: 'function', category: 'Shaping', args: [n('v'), n('width', 0.1)], minArgs: 1, returns: 'num', doc: 'A soft bump at 0 that is `width` wide, repeating every 1: handy for chasers.', example: 'gray(pulse(x - ramp(2), 0.05))' },

  // ── Noise & random ──────────────────────────────────────────────────────
  { name: 'perlin', kind: 'function', category: 'Noise & random', args: [n('x'), n('y', 0), n('z', 0)], minArgs: 1, returns: 'num', doc: 'Smooth Perlin noise, about 0..1. Feed it scaled coordinates and time: perlin(x * 4, y * 4, t).' },
  { name: 'fbm', kind: 'function', category: 'Noise & random', args: [n('x'), n('y', 0), n('z', 0), n('octaves', 4)], minArgs: 1, returns: 'num', doc: 'Fractal noise: Perlin noise layered at finer and finer scales (clouds, smoke).' },
  { name: 'random', kind: 'function', category: 'Noise & random', args: [n('max', 1)], minArgs: 0, returns: 'num', doc: 'A new random number from 0 up to max every time it runs (differs between devices).' },
  { name: 'hash', kind: 'function', category: 'Noise & random', args: [n('a'), n('b', 0)], minArgs: 1, returns: 'num', doc: 'A repeatable pseudo-random 0..1 for the given numbers: hash(px, py) is the same for a pixel every frame and on every device.' },

  // ── Color ───────────────────────────────────────────────────────────────
  { name: 'rgb', kind: 'function', category: 'Color', args: [n('r'), n('g'), n('b')], returns: 'color', doc: 'A color from red, green and blue, each 0..1.' },
  { name: 'hsv', kind: 'function', category: 'Color', args: [n('h'), n('s', 1), n('v', 1)], minArgs: 1, returns: 'color', doc: 'A color from hue (0..1 goes once around the rainbow, and wraps), saturation and brightness.' },
  { name: 'gray', kind: 'function', category: 'Color', args: [n('v')], returns: 'color', doc: 'A gray: white at 1, black at 0.' },
  { name: 'rainbow', kind: 'function', category: 'Color', args: [n('h')], returns: 'color', doc: 'Fully saturated color at hue h: hsv(h, 1, 1).' },
  { name: 'palette', kind: 'function', category: 'Color', args: [n('t'), { name: 'colors…', type: 'color' }], minArgs: 3, returns: 'color', doc: 'Blends through 2 to 8 colors as t goes 0..1 (clamped).', example: 'palette(x, #000000, #ff3300, #ffee88)' },
  { name: 'luma', kind: 'function', category: 'Color', args: [{ name: 'c', type: 'color' }], returns: 'num', doc: 'Perceived brightness of a color, 0..1.' },
  { name: 'rgb2hsv', kind: 'function', category: 'Color', args: [{ name: 'c', type: 'color' }], returns: 'color', doc: 'Hue, saturation and value of a color, as the r, g and b of the result.' },
  { name: 'tex', kind: 'function', category: 'Color', args: [{ name: 'fn', type: 'any', doc: 'A function of one vec2 (texture coordinates) that returns a color or number' }], returns: 'tex', doc: 'Turns your own function into a texture so hydra methods can transform it.', example: 'fn stripes(p) { return gray(square(p.x * 8)) }\ntex(stripes).rotate(t).kaleid(5)' },

  // ── Vectors ─────────────────────────────────────────────────────────────
  { name: 'vec2', kind: 'function', category: 'Vectors', args: [n('x'), n('y')], minArgs: 1, returns: 'vec2', doc: 'A 2D vector. Read parts with .x and .y; colors have .r .g .b; swizzles like .yx work.' },
  { name: 'length', kind: 'function', category: 'Vectors', args: [{ name: 'v', type: 'any' }], returns: 'num', doc: 'Length of a vector.' },
  { name: 'distance', kind: 'function', category: 'Vectors', args: [{ name: 'a', type: 'any' }, { name: 'b', type: 'any' }], returns: 'num', doc: 'Distance between two points.' },
  { name: 'dot', kind: 'function', category: 'Vectors', args: [{ name: 'a', type: 'any' }, { name: 'b', type: 'any' }], returns: 'num', doc: 'Dot product.' },
  { name: 'normalize', kind: 'function', category: 'Vectors', args: [{ name: 'v', type: 'any' }], returns: 'any', doc: 'The vector scaled to length 1.' },
  { name: 'rotate2', kind: 'function', category: 'Vectors', args: [{ name: 'p', type: 'vec2' }, n('angle')], returns: 'vec2', doc: 'Rotates a point around (0, 0) by angle radians.' },

  // ── Arrays ──────────────────────────────────────────────────────────────
  { name: 'array', kind: 'function', category: 'Arrays', args: [n('size')], returns: 'array', doc: 'A list of `size` numbers, all 0 to start. Only as `var name = array(size)`. `array(count)` holds one number per pixel (and `array(width)` / `array(height)` one per column / row) on whatever display it runs. Read and write with name[i]; indexes wrap around.', example: 'var heat = array(count)\nvar levels = array(16)' },
  { name: 'len', kind: 'function', category: 'Arrays', args: [{ name: 'array', type: 'array' }], returns: 'num', doc: 'How many numbers an array holds (for array(count), the display\'s pixel count).' },

  // ── Textures: sources (hydra) ───────────────────────────────────────────
  { name: 'osc', kind: 'texture', category: 'Textures: sources', args: [n('frequency', 60), n('sync', 0.1), n('offset', 0)], minArgs: 0, returns: 'tex', doc: 'Moving sine stripes; offset splits red, green and blue apart into rainbow bands (hydra).', example: 'osc(20, 0.1, 1.2)' },
  { name: 'noise', kind: 'texture', category: 'Textures: sources', args: [n('scale', 10), n('offset', 0.1)], minArgs: 0, returns: 'tex', doc: 'Gray Perlin noise; offset is how fast it changes (hydra). For a single noise number use perlin().', example: 'noise(3, 0.2)' },
  { name: 'voronoi', kind: 'texture', category: 'Textures: sources', args: [n('scale', 5), n('speed', 0.3), n('blending', 0.3)], minArgs: 0, returns: 'tex', doc: 'Drifting cells (hydra).', example: 'voronoi(5, 0.3, 0.3)' },
  { name: 'shape', kind: 'texture', category: 'Textures: sources', args: [n('sides', 3), n('radius', 0.3), n('smoothing', 0.01)], minArgs: 0, returns: 'tex', doc: 'A white polygon on black, centered (hydra). Many sides make a circle.', example: 'shape(60, 0.3, 0.05)' },
  { name: 'gradient', kind: 'texture', category: 'Textures: sources', args: [n('speed', 0)], minArgs: 0, returns: 'tex', doc: 'Red across, green down, blue pulsing at speed (hydra).' },
  { name: 'solid', kind: 'texture', category: 'Textures: sources', args: [n('r', 0), n('g', 0), n('b', 0)], minArgs: 0, returns: 'tex', doc: 'One flat color everywhere. solid(#ff8800) works too.' },
  { name: 'src', kind: 'texture', category: 'Textures: sources', args: [tx('texture')], returns: 'tex', doc: 'Hydra\'s src(): returns the texture it\'s given, so src(in1) and src(prev) read like hydra code.' },

  // ── Textures: geometry ──────────────────────────────────────────────────
  { name: 'rotate', kind: 'method', category: 'Textures: geometry', args: [n('angle', 10), n('speed', 0)], minArgs: 0, returns: 'tex', doc: 'Rotates around the center by angle radians, plus speed radians per second.' },
  { name: 'scale', kind: 'method', category: 'Textures: geometry', args: [n('amount', 1.5), n('xMult', 1), n('yMult', 1), n('offsetX', 0.5), n('offsetY', 0.5)], minArgs: 0, returns: 'tex', doc: 'Zooms in (amount > 1) or out around (offsetX, offsetY).' },
  { name: 'pixelate', kind: 'method', category: 'Textures: geometry', args: [n('pixelX', 20), n('pixelY', 20)], minArgs: 0, returns: 'tex', doc: 'Snaps to a grid of pixelX × pixelY blocks.' },
  { name: 'repeat', kind: 'method', category: 'Textures: geometry', args: [n('repeatX', 3), n('repeatY', 3), n('offsetX', 0), n('offsetY', 0)], minArgs: 0, returns: 'tex', doc: 'Tiles the texture; offsets shift every other row/column.' },
  { name: 'repeatX', kind: 'method', category: 'Textures: geometry', args: [n('reps', 3), n('offset', 0)], minArgs: 0, returns: 'tex', doc: 'Tiles across.' },
  { name: 'repeatY', kind: 'method', category: 'Textures: geometry', args: [n('reps', 3), n('offset', 0)], minArgs: 0, returns: 'tex', doc: 'Tiles down.' },
  { name: 'kaleid', kind: 'method', category: 'Textures: geometry', args: [n('nSides', 4)], minArgs: 0, returns: 'tex', doc: 'Kaleidoscope with nSides mirrored wedges.' },
  { name: 'scroll', kind: 'method', category: 'Textures: geometry', args: [n('scrollX', 0.5), n('scrollY', 0.5), n('speedX', 0), n('speedY', 0)], minArgs: 0, returns: 'tex', doc: 'Shifts the texture (wrapping), optionally moving at a speed.' },
  { name: 'scrollX', kind: 'method', category: 'Textures: geometry', args: [n('scrollX', 0.5), n('speed', 0)], minArgs: 0, returns: 'tex', doc: 'Shifts across.' },
  { name: 'scrollY', kind: 'method', category: 'Textures: geometry', args: [n('scrollY', 0.5), n('speed', 0)], minArgs: 0, returns: 'tex', doc: 'Shifts down.' },

  // ── Textures: color ─────────────────────────────────────────────────────
  { name: 'posterize', kind: 'method', category: 'Textures: color', args: [n('bins', 3), n('gamma', 0.6)], minArgs: 0, returns: 'tex', doc: 'Reduces each channel to `bins` levels.' },
  { name: 'shift', kind: 'method', category: 'Textures: color', args: [n('r', 0.5), n('g', 0), n('b', 0)], minArgs: 0, returns: 'tex', doc: 'Adds to each channel and wraps around.' },
  { name: 'invert', kind: 'method', category: 'Textures: color', args: [n('amount', 1)], minArgs: 0, returns: 'tex', doc: 'Inverts the colors.' },
  { name: 'contrast', kind: 'method', category: 'Textures: color', args: [n('amount', 1.6)], minArgs: 0, returns: 'tex', doc: 'More (above 1) or less contrast.' },
  { name: 'brightness', kind: 'method', category: 'Textures: color', args: [n('amount', 0.4)], minArgs: 0, returns: 'tex', doc: 'Adds amount to every channel.' },
  { name: 'luma', kind: 'method', category: 'Textures: color', args: [n('threshold', 0.5), n('tolerance', 0.1)], minArgs: 0, returns: 'tex', doc: 'Keeps only the parts brighter than threshold.' },
  { name: 'thresh', kind: 'method', category: 'Textures: color', args: [n('threshold', 0.5), n('tolerance', 0.04)], minArgs: 0, returns: 'tex', doc: 'White where brighter than threshold, black elsewhere.' },
  { name: 'color', kind: 'method', category: 'Textures: color', args: [n('r', 1), n('g', 1), n('b', 1)], minArgs: 0, returns: 'tex', doc: 'Multiplies the channels: .color(1, 0.5, 0) tints orange. .color(#ff8800) works too.' },
  { name: 'saturate', kind: 'method', category: 'Textures: color', args: [n('amount', 2)], minArgs: 0, returns: 'tex', doc: 'More (above 1) or less saturated; 0 is gray.' },
  { name: 'hue', kind: 'method', category: 'Textures: color', args: [n('amount', 0.4)], minArgs: 0, returns: 'tex', doc: 'Turns the hue by amount (1 = all the way round).' },
  { name: 'colorama', kind: 'method', category: 'Textures: color', args: [n('amount', 0.005)], minArgs: 0, returns: 'tex', doc: 'Shifts hue, saturation and value together and wraps them: psychedelic color cycling.' },
  { name: 'r', kind: 'method', category: 'Textures: color', args: [n('scale', 1), n('offset', 0)], minArgs: 0, returns: 'tex', doc: 'The red channel as gray.' },
  { name: 'g', kind: 'method', category: 'Textures: color', args: [n('scale', 1), n('offset', 0)], minArgs: 0, returns: 'tex', doc: 'The green channel as gray.' },
  { name: 'b', kind: 'method', category: 'Textures: color', args: [n('scale', 1), n('offset', 0)], minArgs: 0, returns: 'tex', doc: 'The blue channel as gray.' },
  { name: 'gradmap', kind: 'method', category: 'Textures: color', args: [{ name: 'colors…', type: 'color' }], minArgs: 2, returns: 'tex', doc: 'Recolors by brightness through 2 to 8 colors (dark → bright).', example: 'noise(3).gradmap(#000033, #ff0066, #ffee00)' },

  // ── Textures: blend ─────────────────────────────────────────────────────
  { name: 'add', kind: 'method', category: 'Textures: blend', args: [tx(), n('amount', 1)], minArgs: 1, returns: 'tex', doc: 'Adds another texture.' },
  { name: 'sub', kind: 'method', category: 'Textures: blend', args: [tx(), n('amount', 1)], minArgs: 1, returns: 'tex', doc: 'Subtracts another texture.' },
  { name: 'mult', kind: 'method', category: 'Textures: blend', args: [tx(), n('amount', 1)], minArgs: 1, returns: 'tex', doc: 'Multiplies by another texture.' },
  { name: 'blend', kind: 'method', category: 'Textures: blend', args: [tx(), n('amount', 0.5)], minArgs: 1, returns: 'tex', doc: 'Crossfades to another texture.' },
  { name: 'diff', kind: 'method', category: 'Textures: blend', args: [tx()], returns: 'tex', doc: 'Absolute difference of the two.' },
  { name: 'layer', kind: 'method', category: 'Textures: blend', args: [tx()], returns: 'tex', doc: 'Puts another texture on top; its black parts are see-through.' },
  { name: 'mask', kind: 'method', category: 'Textures: blend', args: [tx()], returns: 'tex', doc: 'Shows this texture only where the other is bright.' },

  // ── Textures: modulate ──────────────────────────────────────────────────
  { name: 'modulate', kind: 'method', category: 'Textures: modulate', args: [tx(), n('amount', 0.1)], minArgs: 1, returns: 'tex', doc: 'Warps this texture by another\'s red and green.', example: 'osc(10).modulate(noise(3), 0.3)' },
  { name: 'modulateScale', kind: 'method', category: 'Textures: modulate', args: [tx(), n('multiple', 1), n('offset', 1)], minArgs: 1, returns: 'tex', doc: 'Zooms by another texture.' },
  { name: 'modulateRotate', kind: 'method', category: 'Textures: modulate', args: [tx(), n('multiple', 1), n('offset', 0)], minArgs: 1, returns: 'tex', doc: 'Rotates by another texture.' },
  { name: 'modulatePixelate', kind: 'method', category: 'Textures: modulate', args: [tx(), n('multiple', 10), n('offset', 3)], minArgs: 1, returns: 'tex', doc: 'Pixelates by another texture.' },
  { name: 'modulateKaleid', kind: 'method', category: 'Textures: modulate', args: [tx(), n('nSides', 4)], minArgs: 1, returns: 'tex', doc: 'Kaleidoscope warped by another texture.' },
  { name: 'modulateScrollX', kind: 'method', category: 'Textures: modulate', args: [tx(), n('scrollX', 0.5), n('speed', 0)], minArgs: 1, returns: 'tex', doc: 'Scrolls across by another texture.' },
  { name: 'modulateScrollY', kind: 'method', category: 'Textures: modulate', args: [tx(), n('scrollY', 0.5), n('speed', 0)], minArgs: 1, returns: 'tex', doc: 'Scrolls down by another texture.' },
  { name: 'modulateRepeat', kind: 'method', category: 'Textures: modulate', args: [tx(), n('repeatX', 3), n('repeatY', 3), n('offsetX', 0.5), n('offsetY', 0.5)], minArgs: 1, returns: 'tex', doc: 'Tiles, offset by another texture.' },
  { name: 'modulateHue', kind: 'method', category: 'Textures: modulate', args: [tx(), n('amount', 1)], minArgs: 1, returns: 'tex', doc: 'Moves pixels along the other texture\'s color differences.' },
  { name: 'at', kind: 'method', category: 'Textures: modulate', args: [n('x'), n('y')], minArgs: 1, returns: 'color', doc: 'The texture\'s color at texture coordinates (x, y), or at a vec2. Without .at() a texture gives its color at this pixel.', example: 'in1.at(st + vec2(0.01, 0))' },
  { name: 'out', kind: 'method', category: 'Textures: modulate', args: [], returns: 'tex', doc: 'Hydra\'s .out(): marks the end of a chain. Optional — the last top-level expression is the output.' },

  // ── Audio ───────────────────────────────────────────────────────────────
  { name: 'volume', kind: 'variable', category: 'Audio', returns: 'num', doc: 'Smoothed loudness, 0..1 (the device\'s microphone; simulated in the preview).' },
  { name: 'bass', kind: 'variable', category: 'Audio', returns: 'num', doc: 'Low frequencies, 0..1.' },
  { name: 'mid', kind: 'variable', category: 'Audio', returns: 'num', doc: 'Middle frequencies, 0..1.' },
  { name: 'treble', kind: 'variable', category: 'Audio', returns: 'num', doc: 'High frequencies, 0..1.' },
  { name: 'beat', kind: 'variable', category: 'Audio', returns: 'num', doc: '1 on a detected beat, fading to 0.' },
  { name: 'beatPhase', kind: 'variable', category: 'Audio', returns: 'num', doc: 'A 0..1 ramp that restarts on each beat of the tracked tempo.' },
  { name: 'bpm', kind: 'variable', category: 'Audio', returns: 'num', doc: 'Tracked tempo (0 until one is found).' },
  { name: 'band', kind: 'function', category: 'Audio', args: [n('position')], returns: 'num', doc: 'The spectrum at position 0 (lowest) to 1 (highest), 0..1.', example: 'gray(step(1 - y, band(x)))' },

  // ── Motion ──────────────────────────────────────────────────────────────
  { name: 'gravX', kind: 'variable', category: 'Motion', returns: 'num', doc: 'Which way is down, across the display (-1..1). Hang it upright: 0.' },
  { name: 'gravY', kind: 'variable', category: 'Motion', returns: 'num', doc: 'Which way is down, along the display (1 = down the display).' },
  { name: 'gravZ', kind: 'variable', category: 'Motion', returns: 'num', doc: 'How much down points into the display (lying flat face up: -1).' },
  { name: 'accelX', kind: 'variable', category: 'Motion', returns: 'num', doc: 'Acceleration across, in g, shakes included.' },
  { name: 'accelY', kind: 'variable', category: 'Motion', returns: 'num', doc: 'Acceleration along the display, in g.' },
  { name: 'accelZ', kind: 'variable', category: 'Motion', returns: 'num', doc: 'Acceleration into the display, in g.' },
  { name: 'turn', kind: 'variable', category: 'Motion', returns: 'num', doc: 'How far the display is turned, 0..1 (0.25 = a quarter turn clockwise).' },
  { name: 'shaking', kind: 'variable', category: 'Motion', returns: 'num', doc: 'How much it is being shaken, 0..1.' },
  { name: 'spin', kind: 'variable', category: 'Motion', returns: 'num', doc: 'How fast it is turning, 0..1.' },
  { name: 'tap', kind: 'variable', category: 'Motion', returns: 'num', doc: '1 on a tap, fading to 0.' },
  { name: 'shake', kind: 'variable', category: 'Motion', returns: 'num', doc: '1 when a shake starts, fading to 0.' },

  // ── Clock ───────────────────────────────────────────────────────────────
  { name: 'hour', kind: 'variable', category: 'Clock', returns: 'num', doc: 'Local hour, 0..23 (0 until the device knows the time).' },
  { name: 'minute', kind: 'variable', category: 'Clock', returns: 'num', doc: 'Local minute, 0..59.' },
  { name: 'second', kind: 'variable', category: 'Clock', returns: 'num', doc: 'Local second, 0..59.' },
];

export const BUILTIN_BY_NAME = new Map<string, BuiltinDoc[]>();
for (const b of BUILTINS) {
  const list = BUILTIN_BY_NAME.get(b.name) ?? [];
  list.push(b);
  BUILTIN_BY_NAME.set(b.name, list);
}

/** The documentation entry for a name used in a given role. */
export function builtinDoc(name: string, role: 'value' | 'call' | 'method' | 'any' = 'any'): BuiltinDoc | undefined {
  const list = BUILTIN_BY_NAME.get(name);
  if (!list) return undefined;
  if (role === 'method') return list.find((b) => b.kind === 'method');
  if (role === 'call') return list.find((b) => b.kind === 'function' || b.kind === 'texture') ?? list.find((b) => b.kind !== 'method');
  if (role === 'value') return list.find((b) => b.kind === 'variable' || b.kind === 'constant' || (b.kind === 'texture' && !b.args)) ?? list.find((b) => b.kind !== 'method');
  return list[0];
}

export function signature(b: BuiltinDoc): string {
  if (!b.args) return b.name;
  const min = b.minArgs ?? b.args.filter((a) => a.def === undefined).length;
  const parts = b.args.map((a, i) => (i >= min && a.def !== undefined ? `${a.name} = ${a.def}` : a.name));
  return `${b.kind === 'method' ? '.' : ''}${b.name}(${parts.join(', ')})`;
}
