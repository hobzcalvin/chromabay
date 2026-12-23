// A board converted from WLED keeps WLED's cfg.json and ledmap.json on its filesystem; on first
// connect the app applies them and retires them, with nobody opening a settings page.
import { test, expect, vi, beforeEach } from 'vitest';

const calls: any[] = [];
const more: Record<number, string> = {}; // WLED's other files, by number
let full = ''; // the pattern the device has no room for
let cfgExtra: any = {};
let info: any;
vi.mock('$lib/ble', () => ({
  WLED_FILES: { CFG: 0xf0, LEDMAP: 0xf1, LAST: 0xfa, RETIRE: 0xff },
  WLED_IMPORT_FEAT: 8, WLED_FULL_IMPORT_FEAT: 15, NETWORK_OUTPUT_FEAT: 12,
  WLED_MORE_FILES: { PRESETS: 0, GAPS: 1, PALETTE0: 2 },
  readWledFileInParts: vi.fn(async (_id: string, file: number) => { calls.push(['more', file]); return more[file] ?? null; }),
  keepWledWifi: vi.fn(async () => { calls.push(['wifi']); return true; }),
  writePowerSettings: vi.fn(async (_id: string, p: any) => { calls.push(['power', p]); }),
  writeAudioSettings: vi.fn(async (_id: string, p: any) => { calls.push(['audio', p]); }),
  sendSinglePatternToDevice: vi.fn(async (_id: string, p: any) => { calls.push(['pattern', p.meta.name]); if (p.meta.name === full) throw new Error('library full?'); }),
  LedChipsets: { WS2812_RGB: 22, SK6812_RGBW: 27, TM1814_RGBW: 32, WS2811_400KHZ: 24, TM1829_RGB: 20, UCS8903_RGB: 52, UCS8904_RGBW: 53, APA106_RGB: 47, FW1906_RGBCW: 62, WS2805_RGBCW: 63, TM1914_RGB: 64, SM16825_RGBCW: 65, APA102_SPI: 25, SK9822_SPI: 26, NET_DDP: 70, NET_ARTNET: 71, NET_SACN: 72 },
  ColorOrders: { RGB: 0, RBG: 1, GRB: 2, GBR: 3, BRG: 4, BGR: 5 },
  getDeviceInfo: vi.fn(async () => info),
  readWledFile: vi.fn(async (_id: string, code: number) => {
    calls.push(['read', code]);
    if (code === 0xf0) return JSON.stringify({ ...cfgExtra, id: { name: 'Desk' }, hw: { led: { ins: [{ len: 64, pin: [16], type: 22, order: 0 }], matrix: { panels: [{ w: 8, h: 8, s: true }] } }, btn: { ins: [{ type: 2, pin: [0] }] }, relay: { pin: 12, rev: true } }, def: { bri: 77, ...cfgExtra.def } });
    if (code === 0xf1) return JSON.stringify({ map: Array.from({ length: 64 }, (_, i) => 63 - i) });
    return null;
  }),
  retireWledFiles: vi.fn(async () => { calls.push(['retire']); }),
  setLedConfiguration: vi.fn(async (_id: string, c: any) => { calls.push(['config', c.strips[0].numLeds, c.strips[0].pin, c.globalBrightness]); }),
  setDeviceName: vi.fn(async (_id: string, n: string) => { calls.push(['name', n]); }),
  setButtonPin: vi.fn(async (_id: string, p: number) => { calls.push(['button', p]); }),
  writeDeviceSettings: vi.fn(async (_id: string, p: any) => { calls.push(['settings', p]); }),
  uploadStripLayout: vi.fn(async (_id: string, i: number, l: any) => { calls.push(['layout', i, l.width, l.height, l.map[0]]); }),
}));

const shown = vi.hoisted(() => [] as any[]);
vi.mock('$lib/stores/patternsStore', async () => {
  const { writable, get } = await import('svelte/store');
  const patterns = writable<any[]>([]);
  return { patterns, loadPatterns: async () => {}, importLibraryPattern: async (p: any) => { patterns.set([...get(patterns), p]); return { name: p.meta.name }; } };
});
vi.mock('$lib/stores/deviceLibraryStore', () => ({ markSyncedLocally: () => {} }));
vi.mock('$lib/stores/deviceStore', async () => ({ connectedDevices: (await import('svelte/store')).writable(new Map([['only', {}]])) }));
vi.mock('$lib/stores/cycleStore', async () => {
  const { writable, get } = await import('svelte/store');
  const cycleSeconds = writable(30), cycleCrossfadeSeconds = writable(5), cycleEnabled = writable(false);
  return { cycleSeconds, cycleCrossfadeSeconds, cycleEnabled, exitCycle: async () => {}, applyCycle: async () => { shown.push(['cycle', get(cycleSeconds), get(cycleCrossfadeSeconds)]); } };
});
vi.mock('$lib/flowStore', () => ({ selectPattern: async (p: any) => { shown.push(['show', p.meta.name]); } }));

const { migrateFromWledIfNeeded } = await import('../wledMigration');
const { saveWledImport } = await import('../wledImport');
beforeEach(() => {
  calls.length = 0; shown.length = 0; full = ''; cfgExtra = {}; localStorage.clear();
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

const look = (n: string, extra = {}) => ({ n, on: true, bri: 128, seg: [{ start: 0, stop: 8, startY: 0, stopY: 8, fx: 0, col: [[255, 0, 0]], ...extra }] });
const presetsFile = JSON.stringify({ 0: {}, 1: look('Red'), 2: look('Rainbow', { fx: 9 }), 3: { n: 'Show', playlist: { ps: [1, 2], dur: [150, 150], transition: 20 } } });

test('newer firmware: presets, palettes, gaps, WiFi and the current limit come too', async () => {
  info = { feat: 15, wled: 1, name: 'ChromaBay_1B44', power: 1 };
  cfgExtra = { nw: { ins: [{ ssid: 'Home' }] }, def: { ps: 2 } };
  more[0] = presetsFile;
  const r = await migrateFromWledIfNeeded('dev5', info);
  expect(calls.filter((c) => c[0] === 'more')).toEqual([['more', 1], ['more', 0]]); // no custom palette in use: none read
  expect(calls.find((c) => c[0] === 'config')).toEqual(['config', 64, 16, 128]); // the brightest preset's
  expect(calls.slice(-2)).toEqual([['wifi'], ['retire']]);
  expect(r?.summary).toMatch(/2 presets as patterns, WiFi “Home”/);
  expect(await r!.installPresets!()).toEqual([]);
  expect(calls.slice(-2)).toEqual([['pattern', 'Red'], ['pattern', 'Rainbow']]);
  expect(shown).toEqual([['show', 'Rainbow']]); // WLED's power-on preset

  // The same light again: nothing doubles up in My Patterns, and a boot playlist starts cycling.
  cfgExtra.def.ps = 3;
  const again = await migrateFromWledIfNeeded('dev6', info);
  await again!.installPresets!();
  const { get } = await import('svelte/store');
  expect(get((await import('$lib/stores/patternsStore')).patterns).map((p: any) => p.meta.name)).toEqual(['Red', 'Rainbow']);
  expect(shown.slice(1)).toEqual([['cycle', 15, 2]]);
});

test('a full device keeps the rest in My Patterns, and says so', async () => {
  info = { feat: 15, wled: 1, name: 'ChromaBay_1B44' };
  more[0] = presetsFile;
  full = 'Rainbow';
  const r = await migrateFromWledIfNeeded('dev7', info);
  expect((await r!.installPresets!())[0]).toMatch(/1 of the 2 presets fit/);
});

test("older firmware: presets come from the converter's copy, if it is this light's", async () => {
  const mine = { id: { name: 'Desk' }, hw: { led: { ins: [{ len: 64, pin: [16], type: 22, order: 0 }] } } };
  info = { feat: 8, wled: 1, name: 'ChromaBay_1B44' };
  saveWledImport(mine, { presets: presetsFile });
  expect((await migrateFromWledIfNeeded('dev8', info))?.summary).toContain('2 presets');
  saveWledImport({ ...mine, hw: { led: { ins: [{ len: 10, pin: [4], type: 22 }] } } }, { presets: presetsFile });
  expect((await migrateFromWledIfNeeded('dev9', info))?.installPresets).toBeUndefined();
});
