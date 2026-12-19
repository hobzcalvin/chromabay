# Low-level nodes

Fifteen small operators meant to be combined, for building effects from parts rather than
picking a finished look. Several follow [hydra](https://hydra.ojack.xyz)'s vocabulary (osc,
shape, voronoi, kaleid, thresh, modulate, shift, colorama), the Quasicrystal generator follows
[hypnagogic quasicrystals](https://hypnagogic-quasicrystals.github.io), and Particles follows
WLED's particle-system effects. All are resolution-independent: coordinates are measured
against the display's long side, so a pattern looks the same on a 16×16 and a 64×32 matrix, and
a 1-row strip shows a slice through the middle.

For anything the nodes don't cover, the **Code** node (`script`) takes a program written in
ChromaScript: per-pixel code like Pixelblaze, plus hydra's whole texture vocabulary as chainable
functions (`osc(10).modulate(noise(3)).kaleid(5)`). The app compiles it to compact bytecode that
the board runs. See [CHROMASCRIPT.md](CHROMASCRIPT.md).

## Generators

| Node | What it makes | Typical use |
|---|---|---|
| **Oscillator** (`osc`) | Sine/triangle/saw/square stripes per color channel; *Color offset* splits R, G, B into rainbow bands | Raw periodic signal: a warp map for Displace, stripes for Threshold, grey for Gradient Map |
| **Shape** (`shape`) | One circle or regular polygon (filled or outline), soft edge, spin | A mask (Blend → Multiply), a sprite to Tile or Kaleidoscope |
| **Solid Color** (`solid`) | A constant color, steady, pulsing or strobing | The second input of a Blend: tint, floor, multiply down |
| **Voronoi** (`voronoi`) | Drifting cells, as flat colors, a distance field, or glowing borders | Stained glass, cell borders, an organic map for Displace |
| **Quasicrystal** (`quasicrystal`) | Sum of N plane waves at even angles; 5 or 7 waves never repeat | Slow hypnotic rosettes; mono mode for a grey source |
| **Pinwheel** (`pinwheel`) | N spinning arms, optional twist into a spiral | Spirals, radar sweeps, a rotating mask |
| **Particles** (`particles`) | Fountain, fireworks, snow, or sparks, with gravity, life and trails | Motion that isn't a field |
| **Audio** (`audio`) | The sound as an image: Level, Bass/Mid/Treble → R/G/B, Spectrum, Bars, Beat ([AUDIO_REACTIVITY.md](AUDIO_REACTIVITY.md)) | Blend → Multiply to drive any pattern from the music |
| **Motion** (`motion`) | The motion sensor as an image: a rolling Ball, a Horizon gradient that stays level, Tilt → R/G/B, Shake, Tap ([MOTION_REACTIVITY.md](MOTION_REACTIVITY.md)) | Gradient Map the Horizon; Blend → Add the Ball onto anything |
| **Sand** (`sand`) | Grains that pour the way the display is tipped, pile up, and fly when shaken | Rainbow layers, one color, confetti, glow-when-moving |
| **G-Force** (`gforce`) | A g-meter: a dot pushed off center by acceleration (gravity removed), green → red with strength, optional trail. In a car: speeding up → down, braking → up, turns → sideways | A car / bike dash display; Blend → Add over a dim background |
| **Fluid** (`fluid`) | A liquid (FLIP simulation) that sloshes with the tilt and splashes when shaken; Rain drops water back in from the top (drops/sec, size, speed) so it moves even at rest | Water (foam where fast), rainbow, one color |

## Modifiers (one input)

| Node | What it does |
|---|---|
| **Kaleidoscope** (`kaleid`) | Folds the input into N mirrored wedges around a centre; spin and zoom |
| **Pixelate** (`pixelate`) | Snaps to a coarse grid of blocks (averaged or centre-sampled) |
| **Threshold** (`threshold`) | Splits by brightness: a white/black mask, or a luma key that keeps color |
| **Color Adjust** (`coloradjust`) | Brightness, contrast, saturation, gamma, R/G/B gains; a hue shift that can keep turning, invert, posterize |
| **Polar Warp** (`polar`) | Tunnel (x wraps round the centre, y runs outward, with flow) or the inverse unwrap |
| **RGB Split** (`rgbsplit`) | Chromatic aberration: R and B shifted apart, optional wobble |
| **Gradient Map** (`gradmap`) | Recolors by brightness through three chosen colors; Shift cycles them |

## Two inputs

| Node | What it does |
|---|---|
| **Displace** (`displace`) | Warps input 1 by input 2: R/G as an x/y vector, brightness as a lens, or brightness as a swirl |

## Recipes

- **Liquid**: Plasma → Displace input 1; Oscillator (offset 0.3) → Displace input 2.
- **Neon tunnel**: Oscillator (square) → Polar Warp (tunnel, flow 0.5) → Gradient Map.
- **Stained glass**: Voronoi (cells) → Blend (Multiply) with Voronoi (edges) inverted by Threshold.
- **Mandala**: Perlin Noise → Kaleidoscope (8 segments, spin 0.05) → Color Adjust (contrast 1.6).
- **Shape mask**: any pattern → Blend input 1, Shape → Blend input 2, mode Multiply.
- **Color by band**: any pattern → Blend input 1, Audio (Bass/Mid/Treble → R/G/B) → input 2, mode Multiply.
- **Sky that stays level**: Motion (Horizon) → Gradient Map (navy, orange, gold).
- **Marble**: Plasma → Blend input 1, Motion (Ball) → input 2, mode Add.
- **Car g-meter**: G-Force on its own (the G-Meter example), Full scale 0.5 g for everyday driving, 1 g for a track.

## Where nodes appear in Add Node

- **Generators**: make a look from nothing (Plasma, Rainbow, Oscillator, Text, ...).
- **Special**: Code first (your own program; its two inputs are optional), then generators
  driven by something outside the pattern: Audio, Motion, Sand, Fluid, G-Force, Clock; then the
  test images (Test Rectangle, Venn).
- **Modifiers**: everything that takes an input, one or two; Blend first.

## Merged nodes

Some single-purpose nodes were folded into a bigger one. Patterns that still use the old types
load as the replacement, looking exactly as before: the app converts them whenever it loads a
pattern or sends one to a board (`src/lib/legacyOperators.ts`). The firmware keeps no table
(flash is precious): a board still holding an old pattern from before skips the nodes it
doesn't know until the app sends that pattern again.

| Old node | Now |
|---|---|
| Radial Rainbow (`radial_rainbow`) | **Rainbow**, Style: Radial |
| Hue → Grayscale (`huegray`) | **Brightness ↔ Hue** (`lumahue`, was Brightness → Rainbow), Direction: Hue → Brightness |
| Hue Rotate (`huerotate`) | **Color Adjust**: Hue shift, Hue speed |
| Invert (`invert`) | **Color Adjust**: Invert |
| Posterize (`posterize`) | **Color Adjust**: Posterize levels |
| Scroll (`scroll`) | **Tile & Scroll** (`tile`) with 1 x 1 tiles: Scroll, Scroll vertically |
| Fade (`fade`) | **Solid Color**, Effect: Pulse (hue + saturation become the color; an input it was dimming is dropped: Blend Multiply with a pulsing Solid Color does that) |
| Strobe (`strobe`) | **Solid Color**, Effect: Strobe |

To retire another type: add an entry there, mapping its parameters by name with `fixed` values
for its mode and for any default that differs from the new node's, or with a `convert`
function when values need converting.

`src/lib/tests/operators.test.ts` renders every operator in the WASM engine at its defaults
and checks that the editor's input count for it matches what it reads.
