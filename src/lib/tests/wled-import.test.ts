import { test, expect } from 'vitest';
import { wledConfigToChromaBay, describeWledImport } from '../wledImport';
import { LedChipsets, ColorOrders } from '../ble';

// Trimmed from a real WLED 0.14 cfg.json (Config → Security & Updates → Backup configuration).
const cfg = {
  rev: [1, 0], vid: 2405180,
  id: { mdns: 'wled-porch', name: 'Porch Lights', inv: 'Light' },
  nw: { ins: [{ ssid: 'home', pskl: 10, ip: [0, 0, 0, 0] }] },
  hw: {
    led: {
      total: 256, maxpwr: 850, ledma: 55,
      ins: [{ start: 0, len: 256, pin: [16], order: 0, rev: false, skip: 0, type: 22, ref: false, rgbwm: 3, freq: 0 }],
      matrix: { mpc: 1, panels: [{ b: false, r: false, v: false, s: true, x: 0, y: 0, h: 16, w: 16 }] },
    },
    btn: { max: 4, pull: true, ins: [{ type: 2, pin: [0], macros: [0, 0, 0] }, { type: 0, pin: [-1] }] },
    relay: { pin: 12, rev: false, odrain: false },
  },
  light: { 'scale-bri': 100, gc: { bri: 1, col: 2.8, val: 2.8 } },
  def: { ps: 0, on: true, bri: 96 },
};

test('maps a 16x16 serpentine WS2812 matrix', () => {
  const r = wledConfigToChromaBay(JSON.stringify(cfg));
  expect(r.name).toBe('Porch Lights');
  expect(r.buttonPin).toBe(0);
  expect(r.relay).toEqual({ pin: 12, inverted: false });
  expect(r.config.globalBrightness).toBe(96);
  expect(r.config.strips).toHaveLength(1);
  const s = r.config.strips[0];
  expect(s).toMatchObject({ chipset: LedChipsets.WS2812_RGB, pin: 16, numLeds: 256, width: 16, height: 16, colorOrder: ColorOrders.GRB, gamma: 2.8 });
  expect(s.orientation & 0x08).toBe(0x08);
  expect(r.warnings).toEqual([]);
  expect(describeWledImport(r)).toContain('16×16 on GPIO 16');
});

test('maps several outputs, APA102 clock pin, RGBW, orders, and warns about the rest', () => {
  const c = structuredClone(cfg) as any;
  c.hw.led.matrix = undefined;
  c.light.gc.col = 1.0;
  c.hw.led.ins = [
    { start: 0, len: 60, pin: [2], order: 1, rev: true, skip: 0, type: 30 },
    { start: 60, len: 144, pin: [13, 14], order: 4, type: 51 },
    { start: 204, len: 1, pin: [12], order: 0, type: 43 },
    { start: 205, len: 30, pin: [4], order: 0x30 | 2, type: 22, skip: 1 },
  ];
  const r = wledConfigToChromaBay(c);
  expect(r.config.strips.map((s) => [s.chipset, s.pin, s.clockPin, s.numLeds, s.colorOrder, s.gamma])).toEqual([
    [LedChipsets.SK6812_RGBW, 2, 0, 60, ColorOrders.RGB, 1],
    [LedChipsets.APA102_SPI, 13, 14, 144, ColorOrders.BGR, 1],
    [LedChipsets.WS2812_RGB, 4, 0, 31, ColorOrders.BRG, 1],
  ]);
  expect(r.config.strips[0].orientation & 0x04).toBe(0x04);
  expect(r.warnings.join(' ')).toMatch(/PWM RGB.*skipped/);
  // One picture across the outputs, as in WLED: output 1 is reversed, the last skips an LED.
  expect(r.canvas).toEqual({ width: 235, height: 1 });
  expect(r.layouts.map((l) => l.strip)).toEqual([0, 1, 2]);
  const [a, b, d] = r.layouts.map((l) => l.layout.map);
  expect([a[0], a[59], a[60]]).toEqual([59, 0, -1]);
  expect([b[59], b[60], b[203], b[204]]).toEqual([-1, 0, 143, -1]);
  expect([d[204], d[205], d[234]]).toEqual([-1, 1, 30]);
  // "A segment for each output" and no presets: each plays by itself, which needs no layout.
  c.light.aseg = true;
  expect(wledConfigToChromaBay(c).layouts.map((l) => l.strip)).toEqual([2]); // the skipped LED
});

test('rejects things that are not a WLED config', () => {
  expect(() => wledConfigToChromaBay('not json')).toThrow(/isn't JSON/);
  expect(() => wledConfigToChromaBay({ 0: { n: 'preset' } })).toThrow(/doesn't look like a WLED configuration/);
  expect(() => wledConfigToChromaBay({ hw: { led: { ins: [{ type: 43, pin: [1], len: 1 }] } } })).toThrow(/No LED outputs/);
});

test('a WLED ledmap.json becomes strip 1 layout; 1D maps take the matrix size', async () => {
  const { wledLedmapToLayout } = await import('../wledImport');
  expect(wledLedmapToLayout('{"n":"snake","width":2,"height":2,"map":[0,1,3,-1]}')).toEqual({ width: 2, height: 2, map: [0, 1, 3, -1] });
  expect(wledLedmapToLayout({ map: [3, 2, 1, 0] }, { width: 2, height: 2 })).toEqual({ width: 2, height: 2, map: [3, 2, 1, 0] });
  expect(wledLedmapToLayout({ map: [2, 1, 0] })).toEqual({ width: 3, height: 1, map: [2, 1, 0] });
  expect(wledLedmapToLayout({ width: 3, height: 3, map: [0, 1] })).toBeNull();
  const map = Array.from({ length: 256 }, (_, i) => 255 - i);
  const r = wledConfigToChromaBay(cfg, { ledmap: { map } });
  expect(r.layouts).toEqual([{ strip: 0, layout: { width: 16, height: 16, map } }]);
  expect(describeWledImport(r)).toContain('custom layout');
});

test("WLED's AudioReactive usermod settings carry over to the device's mic settings", () => {
  // As WLED's audio_reactive.h writes them (addToConfig): pins are [sd, ws, sck, mclk].
  const um = {
    AudioReactive: {
      enabled: true,
      analogmic: { pin: 36 },
      digitalmic: { type: 1, pin: [32, 15, 14, -1] },
      config: { squelch: 12, gain: 80, AGC: 2 },
      dynamics: { limiter: true, rise: 50, fall: 900 },
      frequency: { scale: 1 },
      sync: { port: 11988, mode: 0 },
    },
  };
  const r = wledConfigToChromaBay({ ...cfg, um });
  expect(r.audio).toEqual({ en: 1, type: 1, sd: 32, ws: 15, sck: 14, mclk: -1, sq: 12, gain: 80, agc: 2, lim: 1, rise: 50, fall: 900, scale: 1 });
  expect(describeWledImport(r)).toContain('I2S mic on GPIO 32');
  expect(r.warnings).toEqual([]);

  // No usermod: nothing to import.
  expect(wledConfigToChromaBay(cfg).audio).toBeUndefined();

  // A codec ChromaBay can't drive is kept (so it is there once it can) but said so.
  const codec = wledConfigToChromaBay({ ...cfg, um: { AudioReactive: { enabled: true, digitalmic: { type: 2, pin: [26, 25, 27, 0] } } } });
  expect(codec.audio?.type).toBe(2);
  expect(codec.warnings.join(' ')).toMatch(/ES7243/);
});

// What cell x, y of the picture lights: [strip, LED], through the layout or the plain grid.
import { xyToIndex } from '../stripGrid';
function lights(r: ReturnType<typeof wledConfigToChromaBay>, x: number, y: number) {
  const hit: number[][] = [];
  r.config.strips.forEach((s, k) => {
    const l = r.layouts.find((q) => q.strip === k)?.layout;
    const v = l ? l.map[y * l.width + x] : xyToIndex(x, y, s.width!, s.height!, s.orientation, s.numLeds!);
    if (v >= 0 && v < s.numLeds!) hit.push([k, v]);
  });
  return hit;
}
const matrix = (panels: any[], ins: any[]) => ({ ...cfg, hw: { ...cfg.hw, led: { ins, matrix: { mpc: panels.length, panels } } } });
const out = (start: number, len: number, extra = {}) => ({ start, len, pin: [start / 16 + 1], type: 22, order: 0, ...extra });

test("a panel wired from any corner needs no custom layout", () => {
  for (const b of [false, true]) for (const r of [false, true]) for (const v of [false, true]) for (const s of [false, true]) {
    const p = { b, r, v, s, x: 0, y: 0, w: 4, h: 3 };
    const got = wledConfigToChromaBay(matrix([p], [out(0, 12)]));
    expect(got.layouts).toEqual([]);
    const first = v ? [r ? 3 : 0, b ? 2 : 0] : [r ? 3 : 0, b ? 2 : 0]; // LED 0 sits in the starting corner
    expect(lights(got, first[0], first[1])).toEqual([[0, 0]]);
    const second = v ? [first[0], b ? 1 : 1] : [r ? 2 : 1, first[1]];
    expect(lights(got, second[0], second[1])).toEqual([[0, 1]]);
    // The first LED of the second row (or column): straight below when serpentine.
    const turn = v ? 3 : 4;
    const next = v ? [r ? 2 : 1, s ? (b ? 0 : 2) : first[1]] : [s ? (r ? 0 : 3) : first[0], 1];
    expect(lights(got, next[0], next[1])).toEqual([[0, turn]]);
  }
});

test('panels on several outputs make one picture', () => {
  const r = wledConfigToChromaBay(matrix(
    [{ x: 0, y: 0, w: 4, h: 4 }, { x: 4, y: 0, w: 4, h: 4, b: true, r: true }],
    [out(0, 16), out(16, 16, { rev: true })],
  ));
  expect(r.canvas).toEqual({ width: 8, height: 4 });
  expect(lights(r, 0, 0)).toEqual([[0, 0]]);
  expect(lights(r, 3, 3)).toEqual([[0, 15]]);
  expect(lights(r, 7, 3)).toEqual([[1, 15]]); // the panel's first LED, on a reversed output
  expect(lights(r, 4, 0)).toEqual([[1, 0]]);
  expect(describeWledImport(r)).toContain('8×4 on GPIO 1 + GPIO 2');
  expect(r.warnings).toEqual([]);
});

test('2d-gaps.json: missing LEDs are not counted, unused ones are', () => {
  const r = wledConfigToChromaBay(matrix([{ x: 0, y: 0, w: 3, h: 2 }], [out(0, 5)]), { gaps: '[1,-1,0,1,1,1]' });
  expect(r.layouts[0].layout.map).toEqual([0, -1, -1, 2, 3, 4]);
});

test('the current limiter carries over, whole or per output', () => {
  expect(wledConfigToChromaBay(cfg).power).toEqual({ maxma: 850, ledma: 55 });
  const two = matrix([], [out(0, 16, { maxpwr: 1000, ledma: 35 }), out(16, 16, { maxpwr: 2000, ledma: 255 })]);
  expect(wledConfigToChromaBay(two).power).toEqual({ maxma: 3000, ledma: 36 });
  expect(wledConfigToChromaBay(matrix([], [out(0, 16, { maxpwr: 0, ledma: 55 })])).power).toBeUndefined();
});

test('outputs to other devices become network strips', async () => {
  const { withoutNetworkStrips } = await import('../wledImport');
  const r = wledConfigToChromaBay(matrix([], [
    { start: 0, len: 50, type: 80, pin: [192, 168, 1, 20] }, out(48, 16, { start: 50 }), { start: 66, len: 10, type: 82, pin: [0, 0, 0, 0], text: 'shelf.local' },
  ]));
  expect(r.config.strips.map((s) => [s.chipset, s.host, s.numLeds])).toEqual([
    [LedChipsets.NET_DDP, '192.168.1.20', 50], [LedChipsets.WS2812_RGB, undefined, 16], [LedChipsets.NET_ARTNET, 'shelf.local', 10]]);
  const local = withoutNetworkStrips(r);
  expect(local.config.strips).toHaveLength(1);
  expect(local.layouts).toEqual([{ strip: 0, layout: r.layouts[1].layout }]);
});

test('timers that turn the light on and off become the schedule; streaming settings carry over', () => {
  const presets = { 0: {}, 1: { n: 'Evening', on: true, bri: 200, seg: [{ start: 0, stop: 256, fx: 0, col: [[255, 0, 0]] }] }, 2: { n: 'Off', on: false } };
  const timers = { ins: [
    { en: 1, hour: 18, min: 30, macro: 1, dow: 0b1000001 }, // Monday and Sunday
    { en: 1, hour: 23, min: 5, macro: 2, dow: 127, start: { mon: 1, day: 1 }, end: { mon: 12, day: 31 } },
    { en: 0, hour: 5, min: 0, macro: 1 },
  ] };
  const live = { en: true, rlm: true, port: 6454, dmx: { uni: 3, addr: 1, mode: 4 }, timeout: 25 };
  const c = { ...cfg, timers, if: { live, mqtt: { en: true } }, def: { ps: 1, bri: 96 } };
  const r = wledConfigToChromaBay(c, { presets });
  expect(r.settings).toEqual({ sen: true, son: 1110, sof: 1385, sdw: 0b11, tz: -new Date().getTimezoneOffset(), rtproto: 5, rtuni: 3, rtto: 3, rtlayout: true });
  expect(r.bootPreset).toBe(1);
  expect(r.config.globalBrightness).toBe(200); // the presets are relative to the brightest one
  expect(r.warnings).toEqual(['Not carried over: MQTT.']);
  expect(describeWledImport(r)).toMatch(/on at 18:30 and off at 23:05, 1 preset as patterns/);
  // Without presets.json there's no telling what a timer does.
  expect(wledConfigToChromaBay(c).settings?.sen).toBeUndefined();
  expect(wledConfigToChromaBay({ ...c, timers: { ins: [{ en: 1, hour: 255, min: 0, macro: 1 }] } }, { presets }).warnings.join(' ')).toMatch(/schedule wasn't set/);
});

test('only a push button to ground is taken as the button', () => {
  const c = structuredClone(cfg) as any;
  c.hw.btn.ins = [{ type: 5, pin: [27] }, { type: 2, pin: [14] }];
  const r = wledConfigToChromaBay(c);
  expect(r.buttonPin).toBe(14);
  expect(r.warnings.join(' ')).toMatch(/GPIO 27/);
});

test('sorts files by what is in them', async () => {
  const { sortWledFiles } = await import('../wledImport');
  const r = sortWledFiles([
    { name: 'wled_cfg_Porch.json', text: JSON.stringify(cfg) }, { name: 'a.json', text: '{"0":{},"1":{"n":"x","seg":[]}}' },
    { name: 'b.json', text: '{"map":[0]}' }, { name: 'c.json', text: '[1,-1]' }, { name: 'palette1.json', text: '{"palette":[0,"ff0000",255,"0000ff"]}' }, { name: 'd.txt', text: 'hi' }]);
  expect(r.cfg).toBeTruthy();
  expect(Object.keys(r.files).sort()).toEqual(['gaps', 'ledmap', 'palettes', 'presets']);
  expect(r.files.palettes?.[1]).toBeTruthy();
  expect(r.unknown).toEqual(['d.txt']);
});
