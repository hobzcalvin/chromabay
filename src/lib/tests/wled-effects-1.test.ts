// Every WLED effect number, as a pattern: part 1 of 4, in files of their own so they run side by side.
import { test, expect } from 'vitest';
import { checkEffects } from './harness/wledPresets';

test('effects compile and run, on a strip and a matrix, with and without a palette', () => {
  expect(checkEffects(0, 4)).toEqual([]);
}, 60000);
