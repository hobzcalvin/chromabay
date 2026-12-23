// Every WLED effect number, as a pattern: part 3 of 4, in files of their own so they run side by side.
import { test, expect } from 'vitest';
import { checkEffects } from './harness/wledPresets';

test('effects compile and run, on a strip and a matrix, with and without a palette', () => {
  expect(checkEffects(2, 4)).toEqual([]);
}, 60000);
