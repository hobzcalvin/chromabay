// Double-click / double-tap on a slider (paramNeutral.ts): the value where the control has no
// effect, else the default.
import { test, expect } from 'vitest';
import { neutralValue } from '../paramNeutral';

const P = (name: string, def: number, min: number, max: number) => ({ name, default: def, min, max });

test('motion and offsets go to 0, scale factors to 1', () => {
  expect(neutralValue('feedback', P('rotate', 15, -360, 360))).toBe(0);
  expect(neutralValue('feedback', P('zoom', 1.4, 0.25, 4))).toBe(1);
  expect(neutralValue('transform', P('scaleX', 1, 0.05, 4))).toBe(1);
  expect(neutralValue('plasma', P('speed', 1, 0, 5))).toBe(0);
  expect(neutralValue('kaleid', P('segments', 6, 1, 24))).toBe(1);
});

test("no neutral, or none in range: the default", () => {
  expect(neutralValue('rainbow', P('speed', 120, 10, 500))).toBe(120);   // can't stop
  expect(neutralValue('plasma', P('saturation', 255, 0, 255))).toBe(255); // a choice, not an effect
  expect(neutralValue('bands', P('angle', 90, 0, 360))).toBe(90);
  expect(neutralValue('solid', P('brightness', 1, 0, 1))).toBe(1);
  expect(neutralValue('test', P('x', 2, 0, 500))).toBe(2);
});

test('per-node meanings: Color Adjust brightness adds, saturation multiplies', () => {
  expect(neutralValue('coloradjust', P('brightness', 0, -1, 1))).toBe(0);
  expect(neutralValue('coloradjust', P('saturation', 1, 0, 3))).toBe(1);
});
