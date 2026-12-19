// Example ChromaScript programs: the starter code of a new Code node, the editor's Examples
// menu, and a test fixture (every one must compile and render: script.test.ts).

export interface ScriptExample { name: string; description: string; code: string }

export const STARTER = `// A Code node: write a pattern in ChromaScript.
// Tap Reference for every function, or try an example.

param speed = 0.3 in 0..2
param size = 1 in 0.2..4 "Rainbow size"

pixel {
  // x and y run 0..1 across the display; t is time in seconds
  let h = x / size + t * speed
  return hsv(h, 1, wave(y + t * 0.5) * 0.5 + 0.5)
}
`;

export const EXAMPLES: ScriptExample[] = [
  {
    name: 'Rainbow',
    description: 'The classic, Pixelblaze style: hue by position, moving with time.',
    code: STARTER,
  },
  {
    name: 'Hydra kaleidoscope',
    description: 'A hydra-style chain: stripes, warped by noise, folded into a kaleidoscope.',
    code: `// Texture chains work like hydra (hydra.ojack.xyz).
param sides = 5 in 2..12
param warp = 0.3

osc(18, 0.08, 1.4)
  .modulate(noise(2.5, 0.2), warp)
  .rotate(0, 0.1)
  .kaleid(sides)
  .saturate(1.3)
`,
  },
  {
    name: 'Plasma',
    description: 'Overlapping sine waves through a palette.',
    code: `param speed = 0.6 in 0..3
param a = #120058 "Dark"
param b = #ff2f8e "Middle"
param c = #ffd36b "Bright"

pixel {
  let s = t * speed
  let k = sin(u * 5 + s) + sin(v * 4 - s * 1.3) + sin((u + v) * 3 + s * 0.7) + sin(dist * 6 - s)
  return palette(k / 8 + 0.5, a, b, c)
}
`,
  },
  {
    name: 'Ripples',
    description: 'Rings spreading from the center, with a function.',
    code: `param rings = 6 in 1..20
param speed = 0.5 in 0..2

// A soft line at distance r from the center
fn ring(r, width) {
  return 1 - smoothstep(0, width, abs(dist - r))
}

pixel {
  let k = 0
  for i in 0..3 {
    k = max(k, ring(fract(t * speed + i / 3) * 1.4, 0.08))
  }
  return hsv(dist * 0.3 + t * 0.05, 0.8, k + 0.15 * wave(dist * rings - t))
}
`,
  },
  {
    name: 'Fire',
    description: 'Per-column heat that rises and cools: state in an array.',
    code: `param cooling = 0.55
param sparks = 0.6
var heat = array(count)   // one number per pixel, whatever the display

frame {
  // cool everything a little, then let the heat drift up one row
  for r in 0..height {
    for c in 0..width {
      let i = r * width + c
      let below = r + 1 < height ? heat[i + width] : heat[i]
      heat[i] = max(0, (heat[i] * 0.4 + below * 0.6) - random(cooling * 0.08))
    }
  }
  // new sparks along the bottom
  for c in 0..width {
    if random() < sparks * 0.5 {
      heat[(height - 1) * width + c] = 0.7 + random(0.3)
    }
  }
}

pixel {
  let h = heat[index]
  return palette(h, #000000, #8a0b00, #ff5a00, #ffd200, #ffffff)
}
`,
  },
  {
    name: 'Twinkle',
    description: 'Stars that fade in and out, each on its own beat (hash).',
    code: `param density = 0.25
param color = #9fd4ff

pixel {
  let seed = hash(px, py)
  if seed > density { return 0 }
  // each star has its own speed and phase
  let b = wave(t * (0.2 + seed * 2) + seed * 10)
  return color * pow(b, 3)
}
`,
  },
  {
    name: 'Chaser',
    description: 'Comets running along a strip (works on matrices too).',
    code: `param comets = 3 in 1..10
param speed = 0.25 in 0..2
param tail = 0.15 in 0.02..0.5

pixel {
  let p = fract(x * comets - t * speed)
  let b = pow(1 - p, 1 / tail * 0.2) * step(p, 1) * smoothstep(0, tail, 1 - p)
  return hsv(t * 0.1 + floor(x * comets) / comets, 0.9, b)
}
`,
  },
  {
    name: 'Spectrum',
    description: 'Audio: the spectrum as bars (simulated music in the preview).',
    code: `param tint = #ff3d7f

pixel {
  let level = band(x)
  let lit = step(1 - y, level * 1.2)
  return mix(tint * 0.15, hsv(x * 0.6 + beatPhase * 0.2, 0.8, 1), lit) * (0.6 + 0.4 * beat)
}
`,
  },
  {
    name: 'Feedback trails',
    description: 'prev is the last frame: a dot that leaves a fading, zooming trail.',
    code: `param zoom = 1.03 in 1..1.1
param fade = 0.92 in 0.5..1

let dot = shape(40, 0.06, 0.08)
  .scroll(sin(t) * 0.3, cos(t * 1.3) * 0.3)
  .color(1, 0.4, 0.8)

dot.add(prev.scale(zoom).hue(0.01).color(fade, fade, fade))
`,
  },
  {
    name: 'Tint the input',
    description: 'A modifier: connect a pattern to input 1 and wobble its colors.',
    code: `// Wire another node into this one's first input.
param amount = 0.4
param tint = #00c8ff

pixel {
  let warped = in1.at(st + vec2(sin(y * 12 + t * 3), 0) * 0.02 * amount)
  return mix(warped, warped * tint, amount)
}
`,
  },
  {
    name: 'Clock',
    description: 'A ring showing the seconds, minutes and hours.',
    code: `fn hand(value, width) {
  let d = abs(fract(angle + 0.25 - value) - 0.5)
  return 1 - smoothstep(0, width, 0.5 - d)
}

pixel {
  let ring = smoothstep(0.55, 0.6, dist) * (1 - smoothstep(0.95, 1.0, dist))
  let s = hand(second / 60, 0.02)
  let m = hand(minute / 60, 0.03)
  let h = hand((hour % 12) / 12, 0.05)
  return rgb(h, m, s) * ring + gray(0.03)
}
`,
  },
  {
    name: 'Tilt',
    description: 'Motion: a glowing ball that rolls with the tilt.',
    code: `var bx = 0
var by = 0

frame {
  bx = clamp(bx + gravX * dt * 1.5, -0.8, 0.8)
  by = clamp(by + (gravY - 1) * dt * 1.5, -0.8, 0.8)
}

pixel {
  let d = distance(vec2(u, v), vec2(bx, by))
  return hsv(turn, 0.7, 1 - smoothstep(0.05, 0.35, d)) + gray(shaking * 0.3)
}
`,
  },
];
