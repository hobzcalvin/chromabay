// Who takes on whose pattern when a device connects (deviceSession.ts), and the current pattern
// joining every connected device's library.
import { test, expect, vi, beforeEach } from 'vitest';
import { get } from 'svelte/store';

const calls: string[] = [];
let infos: Record<string, any> = {};
let deviceCurrent: any = null;

vi.mock('$lib/ble', () => ({
  PLAYING_STATE_FEAT: 11,
  getDeviceInfo: vi.fn(async (id: string) => infos[id]),
  setCycleOnDevice: vi.fn(async (id: string, on: boolean) => { calls.push(`cycle ${id} ${on ? 'on' : 'off'}`); }),
  syncPatternToAllDevices: vi.fn(async (only?: string[]) => { calls.push(`live ${only?.join(',') ?? 'all'}`); }),
  sendSinglePatternToDevice: vi.fn(async (id: string, p: any) => { calls.push(`lib ${id} ${p.meta.name}`); }),
  sendCycleList: vi.fn(async (id: string, names: string[]) => { calls.push(`list ${id} ${names.join('|')}`); }),
  readCurrentPatternFromDevice: vi.fn(async () => deviceCurrent),
  deletePatternOnDevice: vi.fn(async (id: string, name: string) => { calls.push(`delete ${id} ${name}`); }),
  startButtonEventNotifications: vi.fn(async () => {}),
  pullDeviceLibrary: vi.fn(async () => ({ patterns: [], complete: true })),
}));
vi.mock('$lib/deviceSync', () => ({
  syncCore: vi.fn(async (id: string) => ({ info: infos[id], config: { strips: [] }, fromCache: false })),
  syncLibrary: vi.fn(async () => ({ patterns: [], complete: true, fromCache: false })),
}));
const selected: string[] = [];
vi.mock('$lib/flowStore', () => ({
  selectPattern: vi.fn(async (p: any) => {
    selected.push(p.meta.name);
    const { currentPattern } = await import('../stores/patternsStore');
    currentPattern.set(p);
  }),
}));

const { connectedDevices } = await import('../stores/deviceStore');
const { patterns, currentPattern } = await import('../stores/patternsStore');
const { cycleEnabled, cycleActive, cycleSeconds } = await import('../stores/cycleStore');
const { deviceLibraries } = await import('../stores/deviceLibraryStore');
const { onDeviceConnected } = await import('../deviceSession');

const pat = (name: string, id = name) => ({ nodes: [{ t: 'gradient', p: {}, o: 0 }], meta: { name, output: 0, id } });
function connect(...ids: string[]) {
  connectedDevices.set(new Map(ids.map((id) => [id, { deviceId: id, name: id, services: [], lastConnected: 0, deviceInfo: infos[id] }])));
}

beforeEach(() => {
  calls.length = 0; selected.length = 0; infos = {}; deviceCurrent = null;
  connectedDevices.set(new Map());
  patterns.set([pat('Fire'), pat('Rain')]);
  currentPattern.set(pat('Rain'));
  cycleEnabled.set(false);
  deviceLibraries.set({});
});

test('the only device, playing a pattern in My Patterns: the app takes it on (its own version)', async () => {
  infos.a = { feat: 11, pat: 'Fire', live: 0, cyc: 0 };
  connect('a');
  await onDeviceConnected('a');
  expect(selected).toEqual(['Fire']);
  expect(calls).not.toContain('live a'); // selecting pushes it; no separate push of the old one
});

test('the only device, playing a pattern the app lacks: it is read off the device and added', async () => {
  infos.a = { feat: 11, pat: 'Comet', live: 1, cyc: 0 };
  deviceCurrent = pat('Comet');
  connect('a');
  await onDeviceConnected('a');
  expect(get(patterns).map((p) => p.meta?.name)).toContain('Comet');
  expect(selected).toEqual(['Comet']);
});

test('the only device, cycling: the app turns Cycle on with its settings and sends nothing', async () => {
  infos.a = { feat: 11, pat: 'Fire', live: 0, cyc: 1, cyci: 45000, cycf: 2000 };
  connect('a');
  await onDeviceConnected('a');
  expect(get(cycleEnabled)).toBe(true);
  expect(get(cycleSeconds)).toBe(45);
  expect(calls.filter((c) => c.startsWith('cycle') || c.startsWith('live'))).toEqual([]);
  expect(selected).toEqual([]);
});

test('joining another device: it takes on the app\'s pattern, even though it was playing its own', async () => {
  infos.a = { feat: 11, pat: 'Rain', live: 0, cyc: 0 };
  infos.b = { feat: 11, pat: 'Fire', live: 0, cyc: 1 };
  connect('a', 'b');
  await onDeviceConnected('b');
  expect(selected).toEqual([]);
  expect(calls).toContain('live b');
  expect(calls).toContain('cycle b off');
});

test('joining devices that are cycling: everyone gets the same list, the new one starts cycling', async () => {
  cycleEnabled.set(true);
  infos.a = { feat: 11, pat: 'Fire', live: 0, cyc: 1 };
  infos.b = { feat: 11, pat: 'Comet', live: 0, cyc: 0 };
  connect('a', 'b');
  deviceLibraries.set({ a: [pat('Rain'), pat('Fire')], b: [pat('Comet')] });
  await onDeviceConnected('b');
  expect(calls).toContain('list b Comet|Fire|Rain');
  expect(calls).toContain('list a Comet|Fire|Rain');
  expect(calls).toContain('cycle b on');
});

test('the only device, playing nothing, with the app cycling: it joins the cycle', async () => {
  cycleEnabled.set(true);
  infos.a = { feat: 11, pat: '', live: 1, cyc: 0 };
  connect('a');
  await onDeviceConnected('a');
  expect(calls).toContain('cycle a on');
});

test('a remembered Cycle setting only shows as on while a device is connected', () => {
  cycleEnabled.set(true);
  expect(get(cycleActive)).toBe(false);
  connect('a');
  expect(get(cycleActive)).toBe(true);
  connectedDevices.set(new Map());
  expect(get(cycleActive)).toBe(false);
  expect(get(cycleEnabled)).toBe(true);
});

test('older firmware gets the app\'s pattern and cycle state, as before', async () => {
  infos.a = { feat: 10 };
  connect('a');
  await onDeviceConnected('a');
  expect(calls.slice(0, 2)).toEqual(['live a', 'cycle a off']);
});

test('the current pattern joins every device\'s library, and a rename removes the old name', async () => {
  vi.useFakeTimers();
  try {
    infos.a = { feat: 11 }; infos.b = { feat: 11 };
    connect('a', 'b');
    currentPattern.set(pat('Sparkle', 'id-1'));
    await vi.advanceTimersByTimeAsync(3500);
    expect(calls).toEqual(['lib a Sparkle', 'lib b Sparkle']);
    calls.length = 0;
    currentPattern.set(pat('Sparkle', 'id-1')); // unchanged: not written again
    await vi.advanceTimersByTimeAsync(3500);
    expect(calls).toEqual([]);
    currentPattern.set(pat('Glitter', 'id-1')); // renamed
    await vi.advanceTimersByTimeAsync(3500);
    expect(calls).toEqual(expect.arrayContaining(['delete a Sparkle', 'delete b Sparkle', 'lib a Glitter', 'lib b Glitter']));
  } finally {
    vi.useRealTimers();
  }
});
