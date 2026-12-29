// The devices' stored copies keep up with the app: edits, reverts, additions while cycling, renames.
import { test, expect, vi, beforeEach, afterEach } from 'vitest';
const calls: string[] = [];
vi.mock('$lib/ble', () => ({
  PLAYING_STATE_FEAT: 11, getDeviceInfo: vi.fn(async () => ({ feat: 11 })), setCycleOnDevice: vi.fn(async () => {}),
  syncPatternToAllDevices: vi.fn(async () => {}),
  sendCycleList: vi.fn(async (_: string, n: string[]) => { calls.push('list ' + n.join('|')); }),
  sendSinglePatternToDevice: vi.fn(async (id: string, p: any) => { calls.push(`lib ${id} ${p.meta.name} ${p.nodes[0].p.v}`); }),
  readCurrentPatternFromDevice: vi.fn(),
  deletePatternOnDevice: vi.fn(async (id: string, n: string) => { calls.push(`delete ${id} ${n}`); }),
  startButtonEventNotifications: vi.fn(async () => {}),
}));
const stored = vi.hoisted(() => ({ list: [] as any[], readMs: 0 }));
vi.mock('$lib/deviceSync', () => ({ syncCore: vi.fn(), syncLibrary: vi.fn(async () => {
  const patterns = stored.list; // what it holds when the read starts
  if (stored.readMs) await new Promise((r) => setTimeout(r, stored.readMs));
  return { patterns, complete: true };
}) }));
vi.mock('$lib/flowStore', () => ({ selectPattern: vi.fn(), markPatternClean: vi.fn() }));
const { connectedDevices } = await import('../stores/deviceStore');
const { patterns, currentPattern, renameCurrentPattern } = await import('../stores/patternsStore');
const { deviceLibraries, deviceStateOf, refreshDeviceLibraries, markSyncedLocally, markUnsyncedLocallyOn, savingToDevices, deviceLibrariesLoading } = await import('../stores/deviceLibraryStore');
const { cycleEnabled } = await import('../stores/cycleStore');
const { get } = await import('svelte/store');
await import('../deviceSession');

const pat = (name: string, v: number, id = name) => ({ nodes: [{ t: 'gradient', p: { v }, o: 0 }], meta: { name, output: 0, id } }) as any;
const connect = (id: string) => connectedDevices.set(new Map([[id, { deviceId: id, name: id, services: [], lastConnected: 0, deviceInfo: { feat: 11 } }]]) as any);
function choose(p: any) { // as the app does it: My Patterns first, then the current one
  patterns.update((l) => [...l.filter((q) => q.meta?.id !== p.meta.id), p]);
  currentPattern.set(p);
}
const settle = () => vi.advanceTimersByTimeAsync(3500);
beforeEach(() => {
  vi.useFakeTimers(); calls.length = 0; patterns.set([]); cycleEnabled.set(false);
  connectedDevices.set(new Map()); currentPattern.set(null);
  deviceLibraries.set({ a: [pat('Old', 0)] }); connect('a');
});
afterEach(() => { vi.useRealTimers(); });

test('an edit reaches the device even when another pattern is picked right after', async () => {
  choose(pat('Fire', 1)); await settle(); calls.length = 0;
  choose(pat('Fire', 2)); await vi.advanceTimersByTimeAsync(1000);
  choose(pat('Rain', 1)); await settle();
  expect(calls).toEqual(['lib a Fire 2', 'lib a Rain 1']);
});
test('an edited pattern deleted before the save is not put on the device', async () => {
  choose(pat('Gone', 1)); await settle(); calls.length = 0;
  choose(pat('Gone', 2)); choose(pat('Rain', 1));
  patterns.update((l) => l.filter((p) => p.meta?.name !== 'Gone')); await settle();
  expect(calls).toEqual(['lib a Rain 1']);
});
test('patterns only tapped through are not stored', async () => {
  choose(pat('One', 1)); choose(pat('Two', 1)); choose(pat('Three', 1)); await settle();
  expect(calls).toEqual(['lib a Three 1']);
});
test('changing a value and changing it back leaves the device on the first value', async () => {
  for (const v of [1, 2, 1]) { choose(pat('Wave', v)); await settle(); }
  expect(calls).toEqual(['lib a Wave 1', 'lib a Wave 2', 'lib a Wave 1']);
});
test('where a pattern stands on the devices, whatever the key order', () => {
  const same = { meta: { output: 0, name: 'Fire' }, nodes: [{ p: { v: 2 }, o: 0, t: 'gradient' }] } as any;
  const of = (...libs: any[][]) => deviceStateOf(Object.fromEntries(libs.map((l, i) => [i, l])), pat('Fire', 2), libs.map((_, i) => String(i)));
  expect(of([same], [pat('Fire', 2)])).toBe('current');
  expect(of([same], [])).toBe('missing');
  expect(of([], [pat('Fire', 1)], [same])).toBe('older');
});
test('a push to a device whose list was never read does not pass for its whole list', async () => {
  connect('new'); stored.list = [pat('Theirs', 1), pat('Mine', 1)];
  markSyncedLocally(['new'], pat('Mine', 1));
  await refreshDeviceLibraries();
  expect(get(deviceLibraries).new.map((p) => p.meta?.name)).toEqual(['Theirs', 'Mine']);
});
test('while cycling, a new pattern joins the cycle; an edit alone sends no new list', async () => {
  cycleEnabled.set(true);
  choose(pat('Brand new', 1)); await settle();
  expect(calls).toEqual(['lib a Brand new 1', 'list Brand new|Old']);
  calls.length = 0;
  choose(pat('Brand new', 2)); await settle();
  expect(calls).toEqual(['lib a Brand new 2']);
});
test('a renamed import takes its old name off the device', async () => {
  const orig = pat('Imported', 1, 'x1'); orig.meta.author = 'bob';
  localStorage.setItem('patterns', JSON.stringify([orig]));
  choose(orig); await settle();
  await renameCurrentPattern('Mine'); await settle();
  expect(calls).toEqual(['lib a Imported 1', 'delete a Imported', 'lib a Mine 1']);
});

test('picking a pattern while the device\'s list is being read: syncing, then on the device', async () => {
  connect('slow'); stored.readMs = 5000; stored.list = [pat('Fire', 1), pat('Gone', 1)];
  const fire = pat('Fire', 2);
  const state = () => deviceStateOf(get(deviceLibraries), fire, ['slow'], get(deviceLibrariesLoading));
  try {
    const read = refreshDeviceLibraries();
    await vi.advanceTimersByTimeAsync(10);
    expect(state()).toBe('unknown'); // not "missing": it hasn't been read yet
    choose(fire);
    expect(get(savingToDevices).has('Fire')).toBe(true);
    markUnsyncedLocallyOn('slow', 'Gone');
    await settle();
    expect(calls).toEqual(['lib slow Fire 2']);
    expect(get(savingToDevices).size).toBe(0);
    expect(state()).toBe('current');
    await vi.advanceTimersByTimeAsync(5000); await read; // the read ends with the older copy
    expect(state()).toBe('current');
    expect(get(deviceLibraries).slow.map((p) => p.meta?.name)).toEqual(['Fire']);
  } finally { stored.readMs = 0; }
});
