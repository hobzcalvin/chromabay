// A board converted from WLED keeps WLED's cfg.json and ledmap.json on its filesystem; on first
// connect the app applies them and retires them, with nobody opening a settings page.
import { test, expect, vi, beforeEach } from 'vitest';

const calls: any[] = [];
const more: Record<number, string> = {}; // WLED's other files, by number
let moreButtons: any[] = [];
let cfgExtra: any = {};
let info: any;
vi.mock('$lib/ble', () => ({
  WLED_FILES: { CFG: 0xf0, LEDMAP: 0xf1, LAST: 0xfa, RETIRE: 0xff },
  WLED_IMPORT_FEAT: 8, WLED_FULL_IMPORT_FEAT: 15, NETWORK_OUTPUT_FEAT: 12,
  WLED_MORE_FILES: { PRESETS: 0, GAPS: 1 },
  readWledFileInParts: vi.fn(async (_id: string, file: number) => { calls.push(['more', file]); return more[file] ?? null; }),
  keepWledWifi: vi.fn(async () => { calls.push(['wifi']); return true; }),
  writePowerSettings: vi.fn(async (_id: string, p: any) => { calls.push(['power', p]); }),
  writeAudioSettings: vi.fn(async (_id: string, p: any) => { calls.push(['audio', p]); }),
  LedChipsets: { WS2812_RGB: 22, SK6812_RGBW: 27, TM1814_RGBW: 32, WS2811_400KHZ: 24, TM1829_RGB: 20, UCS8903_RGB: 52, UCS8904_RGBW: 53, APA106_RGB: 47, FW1906_RGBCW: 62, WS2805_RGBCW: 63, TM1914_RGB: 64, SM16825_RGBCW: 65, APA102_SPI: 25, SK9822_SPI: 26, NET_DDP: 70, NET_ARTNET: 71, NET_SACN: 72 },
  ColorOrders: { RGB: 0, RBG: 1, GRB: 2, GBR: 3, BRG: 4, BGR: 5 },
  getDeviceInfo: vi.fn(async () => info),
  readWledFile: vi.fn(async (_id: string, code: number) => {
    calls.push(['read', code]);
    if (code === 0xf0) return JSON.stringify({ ...cfgExtra, id: { name: 'Desk' }, hw: { led: { ins: [{ len: 64, pin: [16], type: 22, order: 0 }], matrix: { panels: [{ w: 8, h: 8, s: true }] } }, btn: { ins: [{ type: 2, pin: [0] }, ...moreButtons] }, relay: { pin: 12, rev: true } }, def: { bri: 77, ...cfgExtra.def } });
    if (code === 0xf1) return JSON.stringify({ map: Array.from({ length: 64 }, (_, i) => 63 - i) });
    return null;
  }),
  retireWledFiles: vi.fn(async () => { calls.push(['retire']); }),
  setLedConfiguration: vi.fn(async (_id: string, c: any) => { calls.push(['config', c.strips[0].numLeds, c.strips[0].pin, c.globalBrightness]); }),
  setDeviceName: vi.fn(async (_id: string, n: string) => { calls.push(['name', n]); }),
  setButtonPin: vi.fn(async (_id: string, p: number) => { calls.push(['button', p]); }),
  BUTTONS_FEAT: 17,
  writeButtons: vi.fn(async (_id: string, c: any) => { calls.push(['buttons', ...c.buttons.map((b: any) => [b.pin, ...b.act])]); return { ...c, max: 24, off: [], note: '' }; }),
  writeDeviceSettings: vi.fn(async (_id: string, p: any) => { calls.push(['settings', p]); }),
  uploadStripLayout: vi.fn(async (_id: string, i: number, l: any) => { calls.push(['layout', i, l.width, l.height, l.map[0]]); }),
}));

const { migrateFromWledIfNeeded } = await import('../wledMigration');
const { saveWledImport } = await import('../wledImport');
beforeEach(() => {
  calls.length = 0; cfgExtra = {}; moreButtons = []; localStorage.clear();
  for (const k of Object.keys(more)) delete more[+k];
});

test('applies the settings WLED left on the device, once, then retires them', async () => {
  info = { feat: 8, wled: 1, name: 'ChromaBay_1B44' };
  const r = await migrateFromWledIfNeeded('dev1', info);
  expect(r?.source).toBe('device');
  expect(calls).toEqual([
    ['read', 0xf0], ['read', 0xf1],
    ['config', 64, 16, 77], ['name', 'Desk'], ['button', 0], ['settings', { rly: 12, rlyinv: true }], ['layout', 0, 8, 8, 63],
    ['retire'],
  ]);
  calls.length = 0;
  expect(await migrateFromWledIfNeeded('dev1', info)).toBeNull();
  expect(calls).toEqual([]);
});

test('every WLED button comes along on firmware that takes several, and older firmware says so', async () => {
  moreButtons = [{ type: 2, pin: [33] }];
  info = { feat: 17, wled: 1, name: 'ChromaBay_1B44' };
  await migrateFromWledIfNeeded('devB', info);
  expect(calls.filter((c) => c[0].startsWith('button'))).toEqual([['buttons', [0, 1, 5, 7], [33, 5, 6, 7]]]);
  calls.length = 0;
  info = { feat: 16, wled: 1, name: 'ChromaBay_1B44' };
  const r = await migrateFromWledIfNeeded('devC', info);
  expect(calls.filter((c) => c[0].startsWith('button'))).toEqual([['button', 0]]);
  expect(r?.warnings.join(' ')).toMatch(/one button.*GPIO 33/);
});

test('keeps a name the user already gave the device', async () => {
  info = { feat: 8, wled: 1, name: 'Porch' };
  await migrateFromWledIfNeeded('dev2', info);
  expect(calls.some((c) => c[0] === 'name')).toBe(false);
});

test('falls back to what the converter saved, for a factory-fresh device only', async () => {
  saveWledImport({ id: { name: 'Shelf' }, hw: { led: { ins: [{ len: 30, pin: [2], type: 22, order: 1 }] } }, def: { bri: 50 } });
  info = { feat: 7, name: 'Already Named' };
  expect(await migrateFromWledIfNeeded('dev3', info)).toBeNull();
  info = { feat: 7, name: 'ChromaBay_00AA' };
  const r = await migrateFromWledIfNeeded('dev4', info);
  expect(r?.source).toBe('saved');
  expect(calls).toEqual([['config', 30, 2, 50], ['name', 'Shelf']]);
  expect(localStorage.getItem('chromabay.wledImport')).toBeNull();
});

const presetsFile = JSON.stringify({ 0: {}, 1: { n: 'Red', on: true, bri: 200, seg: [{ fx: 0 }] }, 2: { n: 'Off', on: false } });
const timers = { ins: [{ en: 1, hour: 18, min: 0, macro: 1, dow: 127 }, { en: 1, hour: 23, min: 0, macro: 2, dow: 127 }] };

test('newer firmware: gaps, timers, WiFi and the current limit come too, but no presets', async () => {
  info = { feat: 15, wled: 1, name: 'ChromaBay_1B44', power: 1 };
  cfgExtra = { nw: { ins: [{ ssid: 'Home' }] }, timers };
  more[0] = presetsFile;
  const r = await migrateFromWledIfNeeded('dev5', info);
  expect(calls.filter((c) => c[0] === 'more')).toEqual([['more', 1], ['more', 0]]);
  expect(calls.find((c) => c[0] === 'config')).toEqual(['config', 64, 16, 77]);
  expect(calls.find((c) => c[0] === 'settings')[1]).toMatchObject({ sen: true, son: 1080, sof: 1380, sdw: 127 });
  expect(calls.slice(-2)).toEqual([['wifi'], ['retire']]);
  expect(r?.summary).toMatch(/on at 18:00 and off at 23:00, WiFi “Home”/);

  // Without timers there's no reason to read presets.json.
  calls.length = 0;
  cfgExtra = {};
  await migrateFromWledIfNeeded('dev6', info);
  expect(calls.filter((c) => c[0] === 'more')).toEqual([['more', 1]]);
});

test("older firmware: the timers' presets come from the converter's copy, if it is this light's", async () => {
  const mine = { id: { name: 'Desk' }, hw: { led: { ins: [{ len: 64, pin: [16], type: 22, order: 0 }] } } };
  info = { feat: 8, wled: 1, name: 'ChromaBay_1B44' };
  cfgExtra = { timers };
  saveWledImport(mine, { presets: presetsFile });
  expect((await migrateFromWledIfNeeded('dev8', info))?.summary).toContain('on at 18:00');
  saveWledImport({ ...mine, hw: { led: { ins: [{ len: 10, pin: [4], type: 22 }] } } }, { presets: presetsFile });
  expect((await migrateFromWledIfNeeded('dev9', info))?.summary).not.toContain('on at');
});
