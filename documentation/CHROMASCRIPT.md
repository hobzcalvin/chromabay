# ChromaScript and the Code node

The **Code** node (`script`) runs a small program you write in the app: a pixel shader in the
spirit of [Pixelblaze](https://electromage.com/docs/language-reference), with
[hydra](https://hydra.ojack.xyz)-style texture chains built in. Add it from **Add Node →
Special**, tap it, then **Edit code** for the full-screen editor.

```
param speed = 0.3 in 0..2
param size = 1 in 0.2..4 "Rainbow size"

pixel {
  let h = x / size + t * speed
  return hsv(h, 1, wave(y + t * 0.5) * 0.5 + 0.5)
}
```

or, hydra style:

```
osc(18, 0.08, 1.4).modulate(noise(2.5, 0.2), 0.3).rotate(0, 0.1).kaleid(5)
```

## How it runs

The app does all the work; the board only runs the result.

1. **The app compiles** the source on every keystroke (`src/lib/script/`): lexer → parser →
   type checking and lowering → optimizer → register allocation → bytecode. Errors appear as you
   type, with suggestions for misspelled names.
2. The bytecode (a few hundred bytes, base64) is stored in the node's `code` parameter, like any
   other parameter, so saving, sharing, the library, cloud sync and BLE/WiFi pushes work
   unchanged. The source is kept in `src` for the app; **live pushes strip it**
   (`stripAppOnlyParams`). A pattern **saved to a board's library** carries it as the node-level
   `s`, which the firmware ignores but stores with the pattern, so pulling the library back
   restores an editable program (`withScriptSourceForLibrary` / `restoreScriptSource`). Live
   pushes (every slider move) leave it out, but once edits stop for 5 seconds, or you leave the
   editor or Interact page, the pattern is pushed once more with the source; the board keeps
   running it untouched (same operators, same bytecode), so its current pattern can be pulled
   back as code too. If the source would pass the board's 16 KB pattern limit, it's left out.
3. **The board runs it** in a tiny register VM (`native/ScriptVM.h`, header-only C++11), the same
   code the editor preview runs as WASM. The bytecode is verified when it loads (every opcode,
   register, jump and array index checked) and every section has an instruction budget, so a
   bad or runaway program shows black, never hangs or crashes the board.

What the compiler does so the board doesn't have to:

- **Inlines every function** and expands every texture chain into plain math at each sample,
  so there are no calls or closures at run time.
- **Folds constants** and simplifies (`x * 1`, `y + 0`, `0.5 * 2` …), and **shares repeated
  work** (common subexpressions).
- **Hoists** everything that's the same for every pixel (anything that depends only on time,
  params, audio, motion…) out of the pixel loop into a once-per-frame *prep* section. Only what
  really varies per pixel runs per pixel.
- Unrolls short constant loops, removes dead code, and packs values into as few registers as
  possible.

Open **Bytecode** in the editor to see the result: size, registers, instructions per section and
a full listing. The examples cost 8–64 instructions per pixel.

### Sections

| Section | Runs | Holds |
|---|---|---|
| init | once, when the program loads | starting values of `var`s and arrays |
| frame | once per frame | the `frame { }` block |
| prep | once per frame (per strip) | pixel-invariant work hoisted out of `pixel` |
| pixel | for every pixel | the `pixel { }` block / the top-level texture |

## The language

### Output

A program has one output: either a `pixel { }` block that **returns** the pixel's color, or a
top-level texture expression (a hydra chain). A pixel block may return a color, a number (gray),
or a texture (sampled at this pixel).

### Values

- **number**: `1`, `0.5`, `.25`, `1e-3`, `0xff`. Everything is 32-bit float.
- **vec2**: `vec2(x, y)`, with `.x` / `.y`. `st` is this pixel's texture coordinate.
- **color**: `#ff8800`, `#f80`, `rgb(1, 0.5, 0)`, `hsv(h, s, v)`; parts `.r .g .b`. Channels are 0..1.
  Arithmetic works per channel, and a number mixes with a color (`c * 0.5`).
- **texture**: `osc()`, `noise()`, `in1`, `prev`, `tex(myFn)` …; chain methods with `.`.
- **true / false** are 1 and 0; any non-zero number is true.

### Declarations

```
name "Lava lamp"                    // the node's name (optional)
param speed = 0.5 in 0..2 "Speed"   // slider (range and label optional)
param mirror = false                // toggle
param tint = #ff8800                // color picker
param style = "Rings" in choice("Waves", "Rings")   // menu; compare: style == "Rings"
private param seed = 7 in 0..100    // private: not on the Interact page

var phase = 0                       // state that persists between frames
var heat = array(count)             // one number per pixel, any display
var levels = array(16)              // fixed size; also [1, 2, 3]

let wobble = sin(t * 2) * 0.1       // a named formula, worked out where it's used

fn ring(r, width) {                 // functions: inlined, no recursion
  return 1 - smoothstep(0, width, abs(dist - r))
}

frame { phase += dt * speed }       // once per frame
pixel { return hsv(phase + x, 1, ring(0.5, 0.1)) }
```

**Params become the node's controls** (sliders in the node popover, automatable with 🔄), up to
8 sliders/toggles/menus and 4 colors. A `choice(...)` without a default starts on its first option.

**The code is the state.** A param's default *is* its value: move the slider in the node popover,
on the Interact page or in the editor's preview, and the number in the code changes with it (to
a precision that suits the range). Params are on the **Interact page by default**; the 🖐️ button
toggles `private` in front of the param in the code, which keeps that param off it (automating a param marks
it `private` too, since a param is either automated or interactive). The Interact page holds 6
controls in all; a param that doesn't fit is written as `private`.

**Named nodes and My nodes.** `name "…"` names the node: the name shows on the node, in the
popover and on the Interact page, and the name field at the top of the editor edits that line.
A named node can be saved with **Save to My nodes**: it then appears under *My nodes* at the
top of Add Node, ready to add to any pattern (× removes it). Saving again under the same name
updates it. My nodes are kept on the device and, when signed in, sync to your other devices
(Supabase table `library_nodes`, the same last-writer-wins sync as the pattern library). The
name is part of the code, so it travels with the node into patterns, devices and the gallery.

**The node's inputs follow the code**: a Code node shows an input only for `in1` / `in2` if the
program reads it, so a generator script has none; applying code that stops reading an input
disconnects it.

### Statements and operators

`let` (local), assignment `= += -= *= /= %= **=` (also to `v.x`, `c.r`, `a[i]`),
`if … { } else if … { } else { }`, `for i in 0..10 { }` (end excluded), `while cond { }`,
`break`, `continue`, `return`. Statements end at a newline (or `;`); a line that ends with an
operator, a comma or an open bracket continues, and so does one that starts with `.`, so chains
can be written one method per line.

Operators, loosest first: `c ? a : b`, `||`/`or`, `&&`/`and`, `== !=`, `< <= > >=`, `+ -`,
`* / %`, unary `- ! not`, `**` (power). Comments: `//` and `/* */`.

### Built-in values

| | |
|---|---|
| Per pixel | `x y` (0..1 across/down), `u v` (centered, aspect-correct, -1..1 on the long side), `st`, `dist`, `angle` (0..1), `index`, `px py` |
| Per frame | `t`/`time` (seconds), `dt`, `frames`, `width height count` |
| Audio | `volume bass mid treble beat beatPhase bpm`, `band(position)` (the spectrum, 0 = lowest) |
| Motion | `gravX gravY gravZ accelX accelY accelZ turn shaking spin tap shake` |
| Clock | `hour minute second` (the board's synced clock) |
| Inputs | `in1 in2` (the node's two inputs, both optional) and `prev` (this node's last frame: feedback) |

A program that reads audio or motion marks its pattern 🎤 / 📳 like the Audio and Motion nodes do
(the compiled code carries those flags).

### Textures (hydra)

Sources `osc noise voronoi shape gradient solid src`, and `in1 in2 prev`, `tex(fn)`. Methods:
geometry (`rotate scale pixelate repeat repeatX repeatY kaleid scroll scrollX scrollY`), color
(`posterize shift invert contrast brightness luma thresh color saturate hue colorama r g b`,
`gradmap`), blending (`add sub layer blend mult diff mask`), modulation (`modulate
modulateScale modulateRotate modulatePixelate modulateRepeat modulateKaleid modulateScrollX
modulateScrollY modulateHue`), `.at(x, y)` (sample anywhere, giving a color) and `.out()`
(optional, for hydra habits). Arguments follow hydra's, including defaults; `osc` matches hydra's
formula.

## Limits

- 256 registers, 8 slider/toggle/menu params + 4 colors, arrays up to 8192 numbers in total
  (`array(count)`-style arrays share what fixed-size ones leave, so they fit any display that
  fits the budget).
- Per pixel, 4096 instructions; per frame, 200 000. Past that, the section stops and the editor
  shows **step budget hit**. A program that keeps running past them gets less, so it can't slow
  the device to a crawl: once 8 pixels of a frame have run out, the rest of that frame's pixels
  share 32 768 instructions (at least 64 each), and a frame block that runs out gets half as many
  next time, down to 20 000, until it finishes again.
- No recursion (functions are inlined); `while` loops are bounded only by the budget.
- When one graph drives several strips, `frame` and `var` state are shared: `frame` runs once
  per frame, not once per strip.

## Files

| File | |
|---|---|
| `native/ScriptVM.h` | bytecode format, verifier, VM (firmware + WASM) |
| `native/ScriptOperator.h` | the `script` operator: params, inputs, sections, status |
| `src/lib/script/` | compiler (`lexer parser lower ir codegen`), `builtins.ts` (the catalog the compiler, autocomplete, hover help and this reference come from), `examples.ts`, `nodeParams.ts` (the node's controls, value carry-over, stripping `src`), `editorSupport.ts` (CodeMirror language) |
| `src/lib/components/CodeEditor.svelte` | the full-screen editor |
| `src/lib/tests/script*.test.ts` | language, VM, editor and node tests |

## Function reference

### Pixel

| Name | What it does |
|---|---|
| `x` | Pixel position across the display, 0 at the left edge to 1 at the right. |
| `y` | Pixel position down the display, 0 at the top to 1 at the bottom. A one-row strip is 0.5. |
| `u` | Centered, aspect-correct x: -1..1 across the longer side, so circles stay round on any display. |
| `v` | Centered, aspect-correct y, in the same units as u (0 on a one-row strip). |
| `st` | Texture coordinates of this pixel: u and v mapped to 0..1. Textures are sampled here by default. |
| `dist` | Distance from the center, in u/v units (1 = the middle of the longer edge). |
| `angle` | Angle around the center, 0..1 (one full turn), starting to the right and turning clockwise. |
| `index` | Pixel number, 0 to count - 1, row by row. |
| `px` | Pixel column, 0 to width - 1. |
| `py` | Pixel row, 0 to height - 1. |
| `in1` | The picture on the node's first input, as a texture. Use it as a color, or transform it: in1.scrollX(t * 0.1). |
| `in2` | The picture on the node's second input, as a texture. |
| `prev` | This node's own output from the previous frame (feedback), like hydra's src(o0). |

### Time & display

| Name | What it does |
|---|---|
| `t` | Time in seconds, shared by every synced device. |
| `time` | Same as t (hydra spelling). Called as time(interval) it is Pixelblaze's sawtooth: see time(). |
| `dt` | Seconds since the last frame. Multiply speeds by dt in frame { } so motion is the same at any frame rate. |
| `width` | Display width in pixels. |
| `height` | Display height in pixels (1 for a strip). |
| `count` | Number of pixels (width × height). |
| `frames` | How many frames have run since the code loaded. |

### Math

| Name | What it does |
|---|---|
| `PI` | π, 3.14159… |
| `TAU` | 2π, one full turn in radians. |
| `sin(a)` | Sine of an angle in radians (-1..1). Works on numbers, vec2s and colors (per component), like most math functions. |
| `cos(a)` | Cosine of an angle in radians. |
| `tan(a)` | Tangent of an angle in radians. |
| `asin(v)` | Arc sine, in radians. |
| `acos(v)` | Arc cosine, in radians. |
| `atan(v)` | Arc tangent, in radians. |
| `atan2(y, x)` | Angle of the point (x, y) in radians, -π..π. |
| `abs(v)` | Absolute value. |
| `sign(v)` | -1, 0 or 1. |
| `floor(v)` | Rounds down. |
| `ceil(v)` | Rounds up. |
| `round(v)` | Rounds to the nearest whole number. |
| `fract(v)` | The part after the decimal point (always 0..1): fract(2.3) is 0.3, fract(-0.25) is 0.75. |
| `sqrt(v)` | Square root (0 for negative numbers). |
| `pow(base, exponent)` | base to the power exponent (also written base ** exponent). |
| `exp(v)` | e to the power v. |
| `log(v)` | Natural logarithm. |
| `log2(v)` | Base-2 logarithm. |
| `min(a, b)` | The smaller of a and b (per component). |
| `max(a, b)` | The larger of a and b (per component). |
| `mod(a, b)` | Remainder that is never negative for a positive b (also written a % b). |
| `clamp(v, lo = 0, hi = 1)` | Keeps v between lo and hi (0 and 1 if left out). |
| `mix(a, b, amount)` | Blends from a (amount 0) to b (amount 1). Works on numbers, vec2s and colors. |
| `map(v, inLo, inHi, outLo, outHi)` | Re-scales v from the range inLo..inHi to outLo..outHi (not clamped). |

### Shaping

| Name | What it does |
|---|---|
| `wave(v)` | A smooth 0..1 wave with period 1 (Pixelblaze): (1 + sin(v·2π)) / 2. |
| `triangle(v)` | A 0→1→0 triangle wave with period 1. |
| `square(v, duty = 0.5)` | 1 for the first `duty` of each period of 1, else 0. |
| `step(edge, v)` | 0 below edge, 1 at or above it. |
| `smoothstep(lo, hi, v)` | A smooth 0→1 ramp as v goes from lo to hi. |
| `ramp(seconds = 1)` | A sawtooth that climbs 0→1 every `seconds` seconds. |
| `time(interval)` | Pixelblaze's time(): a 0→1 sawtooth that repeats every 65.536 × interval seconds. |
| `pulse(v, width = 0.1)` | A soft bump at 0 that is `width` wide, repeating every 1: handy for chasers. |

### Noise & random

| Name | What it does |
|---|---|
| `perlin(x, y = 0, z = 0)` | Smooth Perlin noise, about 0..1. Feed it scaled coordinates and time: perlin(x * 4, y * 4, t). |
| `fbm(x, y = 0, z = 0, octaves = 4)` | Fractal noise: Perlin noise layered at finer and finer scales (clouds, smoke). |
| `random(max = 1)` | A new random number from 0 up to max every time it runs (differs between devices). |
| `hash(a, b = 0)` | A repeatable pseudo-random 0..1 for the given numbers: hash(px, py) is the same for a pixel every frame and on every device. |

### Color

| Name | What it does |
|---|---|
| `rgb(r, g, b)` | A color from red, green and blue, each 0..1. |
| `hsv(h, s = 1, v = 1)` | A color from hue (0..1 goes once around the rainbow, and wraps), saturation and brightness. |
| `gray(v)` | A gray: white at 1, black at 0. |
| `rainbow(h)` | Fully saturated color at hue h: hsv(h, 1, 1). |
| `palette(t, colors…)` | Blends through 2 to 8 colors as t goes 0..1 (clamped). |
| `luma(c)` | Perceived brightness of a color, 0..1. |
| `rgb2hsv(c)` | Hue, saturation and value of a color, as the r, g and b of the result. |
| `tex(fn)` | Turns your own function into a texture so hydra methods can transform it. |

### Vectors

| Name | What it does |
|---|---|
| `vec2(x, y)` | A 2D vector. Read parts with .x and .y; colors have .r .g .b; swizzles like .yx work. |
| `length(v)` | Length of a vector. |
| `distance(a, b)` | Distance between two points. |
| `dot(a, b)` | Dot product. |
| `normalize(v)` | The vector scaled to length 1. |
| `rotate2(p, angle)` | Rotates a point around (0, 0) by angle radians. |

### Arrays

| Name | What it does |
|---|---|
| `array(size)` | A list of `size` numbers, all 0 to start. Only as `var name = array(size)`. `array(count)` holds one number per pixel (and `array(width)` / `array(height)` one per column / row) on whatever display it runs. Read and write with name[i]; indexes wrap around. |
| `len(array)` | How many numbers an array holds (for array(count), the display's pixel count). |

### Textures: sources

| Name | What it does |
|---|---|
| `osc(frequency = 60, sync = 0.1, offset = 0)` | Moving sine stripes; offset splits red, green and blue apart into rainbow bands (hydra). |
| `noise(scale = 10, offset = 0.1)` | Gray Perlin noise; offset is how fast it changes (hydra). For a single noise number use perlin(). |
| `voronoi(scale = 5, speed = 0.3, blending = 0.3)` | Drifting cells (hydra). |
| `shape(sides = 3, radius = 0.3, smoothing = 0.01)` | A white polygon on black, centered (hydra). Many sides make a circle. |
| `gradient(speed = 0)` | Red across, green down, blue pulsing at speed (hydra). |
| `solid(r = 0, g = 0, b = 0)` | One flat color everywhere. solid(#ff8800) works too. |
| `src(texture)` | Hydra's src(): returns the texture it's given, so src(in1) and src(prev) read like hydra code. |

### Textures: geometry

| Name | What it does |
|---|---|
| `.rotate(angle = 10, speed = 0)` | Rotates around the center by angle radians, plus speed radians per second. |
| `.scale(amount = 1.5, xMult = 1, yMult = 1, offsetX = 0.5, offsetY = 0.5)` | Zooms in (amount > 1) or out around (offsetX, offsetY). |
| `.pixelate(pixelX = 20, pixelY = 20)` | Snaps to a grid of pixelX × pixelY blocks. |
| `.repeat(repeatX = 3, repeatY = 3, offsetX = 0, offsetY = 0)` | Tiles the texture; offsets shift every other row/column. |
| `.repeatX(reps = 3, offset = 0)` | Tiles across. |
| `.repeatY(reps = 3, offset = 0)` | Tiles down. |
| `.kaleid(nSides = 4)` | Kaleidoscope with nSides mirrored wedges. |
| `.scroll(scrollX = 0.5, scrollY = 0.5, speedX = 0, speedY = 0)` | Shifts the texture (wrapping), optionally moving at a speed. |
| `.scrollX(scrollX = 0.5, speed = 0)` | Shifts across. |
| `.scrollY(scrollY = 0.5, speed = 0)` | Shifts down. |

### Textures: color

| Name | What it does |
|---|---|
| `.posterize(bins = 3, gamma = 0.6)` | Reduces each channel to `bins` levels. |
| `.shift(r = 0.5, g = 0, b = 0)` | Adds to each channel and wraps around. |
| `.invert(amount = 1)` | Inverts the colors. |
| `.contrast(amount = 1.6)` | More (above 1) or less contrast. |
| `.brightness(amount = 0.4)` | Adds amount to every channel. |
| `.luma(threshold = 0.5, tolerance = 0.1)` | Keeps only the parts brighter than threshold. |
| `.thresh(threshold = 0.5, tolerance = 0.04)` | White where brighter than threshold, black elsewhere. |
| `.color(r = 1, g = 1, b = 1)` | Multiplies the channels: .color(1, 0.5, 0) tints orange. .color(#ff8800) works too. |
| `.saturate(amount = 2)` | More (above 1) or less saturated; 0 is gray. |
| `.hue(amount = 0.4)` | Turns the hue by amount (1 = all the way round). |
| `.colorama(amount = 0.005)` | Shifts hue, saturation and value together and wraps them: psychedelic color cycling. |
| `.r(scale = 1, offset = 0)` | The red channel as gray. |
| `.g(scale = 1, offset = 0)` | The green channel as gray. |
| `.b(scale = 1, offset = 0)` | The blue channel as gray. |
| `.gradmap(colors…)` | Recolors by brightness through 2 to 8 colors (dark → bright). |

### Textures: blend

| Name | What it does |
|---|---|
| `.add(texture, amount = 1)` | Adds another texture. |
| `.sub(texture, amount = 1)` | Subtracts another texture. |
| `.mult(texture, amount = 1)` | Multiplies by another texture. |
| `.blend(texture, amount = 0.5)` | Crossfades to another texture. |
| `.diff(texture)` | Absolute difference of the two. |
| `.layer(texture)` | Puts another texture on top; its black parts are see-through. |
| `.mask(texture)` | Shows this texture only where the other is bright. |

### Textures: modulate

| Name | What it does |
|---|---|
| `.modulate(texture, amount = 0.1)` | Warps this texture by another's red and green. |
| `.modulateScale(texture, multiple = 1, offset = 1)` | Zooms by another texture. |
| `.modulateRotate(texture, multiple = 1, offset = 0)` | Rotates by another texture. |
| `.modulatePixelate(texture, multiple = 10, offset = 3)` | Pixelates by another texture. |
| `.modulateKaleid(texture, nSides = 4)` | Kaleidoscope warped by another texture. |
| `.modulateScrollX(texture, scrollX = 0.5, speed = 0)` | Scrolls across by another texture. |
| `.modulateScrollY(texture, scrollY = 0.5, speed = 0)` | Scrolls down by another texture. |
| `.modulateRepeat(texture, repeatX = 3, repeatY = 3, offsetX = 0.5, offsetY = 0.5)` | Tiles, offset by another texture. |
| `.modulateHue(texture, amount = 1)` | Moves pixels along the other texture's color differences. |
| `.at(x, y)` | The texture's color at texture coordinates (x, y), or at a vec2. Without .at() a texture gives its color at this pixel. |
| `.out()` | Hydra's .out(): marks the end of a chain. Optional — the last top-level expression is the output. |

### Audio

| Name | What it does |
|---|---|
| `volume` | Smoothed loudness, 0..1 (the device's microphone; simulated in the preview). |
| `bass` | Low frequencies, 0..1. |
| `mid` | Middle frequencies, 0..1. |
| `treble` | High frequencies, 0..1. |
| `beat` | 1 on a detected beat, fading to 0. |
| `beatPhase` | A 0..1 ramp that restarts on each beat of the tracked tempo. |
| `bpm` | Tracked tempo (0 until one is found). |
| `band(position)` | The spectrum at position 0 (lowest) to 1 (highest), 0..1. |

### Motion

| Name | What it does |
|---|---|
| `gravX` | Which way is down, across the display (-1..1). Hang it upright: 0. |
| `gravY` | Which way is down, along the display (1 = down the display). |
| `gravZ` | How much down points into the display (lying flat face up: -1). |
| `accelX` | Acceleration across, in g, shakes included. |
| `accelY` | Acceleration along the display, in g. |
| `accelZ` | Acceleration into the display, in g. |
| `turn` | How far the display is turned, 0..1 (0.25 = a quarter turn clockwise). |
| `shaking` | How much it is being shaken, 0..1. |
| `spin` | How fast it is turning, 0..1. |
| `tap` | 1 on a tap, fading to 0. |
| `shake` | 1 when a shake starts, fading to 0. |

### Clock

| Name | What it does |
|---|---|
| `hour` | Local hour, 0..23 (0 until the device knows the time). |
| `minute` | Local minute, 0..59. |
| `second` | Local second, 0..59. |
