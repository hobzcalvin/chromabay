/**
 * Ready-made patterns for the sensor features, offered from the device's Motion and Audio
 * settings ("Add examples to my patterns"). Plain serialized patterns (patternSerializer.ts):
 * the same thing the editor saves, so they can be opened, edited and sent like any other.
 * Adding skips any whose name is already in the library.
 */
import type { SerializedPattern } from './patternSerializer';
import { forkToLibrary, getStoredPatterns } from './stores/patternsStore';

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

/** Add any missing examples to the library; returns the names added. */
export async function addExamples(list: SerializedPattern[]): Promise<string[]> {
  const have = new Set((await getStoredPatterns()).map((p) => p.meta?.name));
  const added: string[] = [];
  for (const p of list) {
    if (have.has(p.meta.name)) continue;
    const { name } = await forkToLibrary(structuredClone(p));
    added.push(name);
  }
  return added;
}
