/**
 * The motion example patterns: the patterns published to the gallery that the device's Motion
 * settings offer ("Add motion example patterns", examplePatterns.ts). The app never adds these
 * copies itself: it adds the gallery entries with exactly this content (matched by content
 * hash), so what this file defines is which gallery patterns count as the examples, and the
 * source scripts/publish-motion-examples.mjs publishes. Editing one here means publishing it
 * again, or the button stops finding it.
 *
 * Plain data with no runtime imports, so the publish script can load it straight from Node.
 */
import type { SerializedPattern } from './patternSerializer';

const pat = (name: string, nodes: SerializedPattern['nodes'], output = 0): SerializedPattern =>
  ({ nodes, meta: { name, output } });

export const MOTION_EXAMPLES: SerializedPattern[] = [
  // Rainbow sand that pours the way the display is tipped and flies when it's shaken.
  pat('Sand Pour', [{ t: 'sand', o: 0, p: { amount: 0.45 }, x: { amount: 0, gravity: 1 } }]),
  // Coloured water that mixes as it sloshes.
  pat('Rainbow Water', [{ t: 'fluid', o: 0, p: { colors: 1, amount: 0.5 }, x: { amount: 0, splash: 1 } }]),
  // Blue water with white foam where it moves fast.
  pat('Ocean in a Box', [{ t: 'fluid', o: 0, p: { amount: 0.4, splash: 0.85 } }]),
  // A sunset gradient that stays level however the display is turned.
  pat('Level Horizon', [
    { t: 'motion', o: 0, p: { mode: 1 } },
    { t: 'gradmap', o: 1, i: 0, p: { dark: '#08104a', mid: '#ff5a1f', light: '#ffd56a' } },
  ], 1),
  // A glowing ball rolling on a slowly drifting plasma.
  pat('Marble', [
    { t: 'plasma', o: 0, p: { speed: 0.4, saturation: 200 } },
    { t: 'motion', o: 1, p: { mode: 0, size: 0.15, color: '#ffffff' } },
    { t: 'blend', o: 0, i: 0, i2: 1, p: { blend_mode: 1, opacity: 1 } },
  ]),
  // A rainbow whose stripes turn with the display, and run faster the harder you shake it.
  pat('Shake the Rainbow', [{
    t: 'rainbow', o: 0,
    m: {
      angle: { s: 18, lo: 0, hi: 360, pr: 0.3 },
      speed: { s: 15, lo: 60, hi: 500, pr: 0.8 },
    },
  }]),
  // A g-meter for a car: the dot swings down when speeding up, up when braking, and to the
  // outside of a turn; green when gentle, red at 0.5 g.
  pat('G-Meter', [{ t: 'gforce', o: 0, p: { range: 0.5, trail: 0.4 } }]),
  // A plasma that flashes white on every tap.
  pat('Tap Flash', [
    { t: 'plasma', o: 0, p: { speed: 0.6 } },
    { t: 'motion', o: 1, p: { mode: 4, color: '#ffffff' } },
    { t: 'blend', o: 0, i: 0, i2: 1, p: { blend_mode: 1, opacity: 1 } },
  ]),
];

