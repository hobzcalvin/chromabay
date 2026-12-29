// Buttons (firmware feat >= 17): the wire format must match esp32/src/buttons.h.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { BUTTON_ACTIONS, defaultActions, encodeButtons, parseButtons } from '../buttons';
import { buttonPinNote, gpioChoices } from '../gpio';

test('encodes every button as pin, click, double click, long press', () => {
  expect([...encodeButtons({ gap: 450, buttons: [{ pin: 42, act: [1, 5, 7] }, { pin: 17, act: [6, 0, 3] }] })])
    .toEqual([1, 0xc2, 0x01, 42, 1, 5, 7, 17, 6, 0, 3]);
  expect([...encodeButtons({ gap: 5, buttons: [] })]).toEqual([1, 150, 0]);
});

test('reads the device\'s answer, and waits while it is still applying a write', () => {
  expect(parseButtons('{"gap":300,"max":24,"b":[[42,1,5,7]],"off":[42],"pend":0,"note":"GPIO 8 is used by the LEDs"}'))
    .toEqual({ gap: 300, max: 24, buttons: [{ pin: 42, act: [1, 5, 7] }], off: [42], note: 'GPIO 8 is used by the LEDs' });
  expect(parseButtons('{"gap":300,"max":24,"b":[],"off":[],"pend":1,"note":""}')).toBeNull();
});

test('offers exactly the actions the firmware knows', () => {
  const h = readFileSync('esp32/src/buttons.h', 'utf8');
  const fw = [...h.matchAll(/^\s+ACT_\w+ = (\d+),/gm)].map((m) => +m[1]);
  expect(fw.length).toBe(10);
  expect(BUTTON_ACTIONS.map((a) => a.value).sort((a, b) => a - b)).toEqual(fw);
  const d = h.match(/act\[SLOTS\] = \{ (\w+), (\w+), (\w+) \}/)!.slice(1).map((n) => +h.match(new RegExp(`${n} = (\\d+)`))![1]);
  expect(defaultActions(0)).toEqual(d);
});

test('warns about pins that need care', () => {
  expect(buttonPinNote('esp32', 34)).toMatch(/pull-up/);
  expect(buttonPinNote('esp32s3', 19)).toMatch(/USB/);
  expect(buttonPinNote('esp32s3', 0)).toMatch(/powering on/);
  expect(buttonPinNote('esp32s3', 42)).toBe('');
  expect(gpioChoices('esp32s3')).toContain(42);
});
