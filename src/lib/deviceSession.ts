// What happens between the app and a device beyond single commands: who takes on whose pattern
// when a device connects, keeping the current pattern in every device's library, and following
// a device's button.
//
// On a new connection (firmware feat >= 11, which reports what it's playing; older firmware just
// gets the app's pattern and cycle state, as before). "Cycling" counts as a pattern of its own:
//   - Other devices already connected → the new one joins them: the app's cycle if the app is
//     cycling (same name list, same clock, so the same pattern), else the app's pattern.
//   - The only device, and it's cycling → the app turns Cycle on with the device's settings.
//   - The only device, playing a pattern → the app takes it on: the same-named pattern in My
//     Patterns (the app's version wins and is sent back), or, if My Patterns has no such name,
//     the device's pattern read off it and added to My Patterns.
//   - The only device, playing nothing → it takes on the app's pattern (or cycle).
//
// The current pattern always joins every connected device's library (and so its cycle and its
// button's next-pattern list): when it's picked, a few seconds after an edit settles, and when a
// device connects. A rename removes the old name from the devices. Except on devices whose owner
// doesn't let this app change what's stored there (deviceAccess.ts).
import { get } from 'svelte/store';
import {
  getDeviceInfo, setCycleOnDevice, syncPatternToAllDevices, sendSinglePatternToDevice,
  readCurrentPatternFromDevice, deletePatternOnDevice, startButtonEventNotifications,
  PLAYING_STATE_FEAT, type DeviceInfo,
} from './ble';
import { syncCore } from './deviceSync';
import { takingPatterns } from './deviceAccess';
import { connectedDevices, getConnectedDevicesList } from './stores/deviceStore';
import { deviceLibraries, markSyncedLocally, markUnsyncedLocallyOn } from './stores/deviceLibraryStore';
import { patterns, currentPattern, importLibraryPattern, loadPatterns } from './stores/patternsStore';
import { cycleEnabled, adoptCycleState, applyCycleTo, connectedCycleList, normalizedCycleSettings } from './stores/cycleStore';
import type { SerializedPattern } from './patternSerializer';
import { writable } from 'svelte/store';

/** The last button gesture a device reported, for the Devices page to mention. */
export const lastButtonEvent = writable<{ deviceId: string; event: string; at: number } | null>(null);

const connectedIds = () => getConnectedDevicesList(get(connectedDevices)).map((d) => d.deviceId);

async function selectByName(name: string): Promise<boolean> {
  // A device reconnecting as the app starts can get here before My Patterns has loaded; an
  // empty list would read as "not there" and import a duplicate.
  if (!get(patterns).length) await loadPatterns();
  const p = get(patterns).find((x) => x.meta?.name === name);
  if (!p) return false;
  const { selectPattern } = await import('./flowStore');
  await selectPattern(p);
  return true;
}

/** Make the app's current pattern the one on this device's LEDs: by name, else read it off. */
async function takeOnDevicePattern(deviceId: string, name: string): Promise<boolean> {
  if (await selectByName(name)) return true;
  const p = await readCurrentPatternFromDevice(deviceId).catch((e) => { console.warn('[session] read current failed', e); return null; });
  if (!p || p.meta?.name !== name) return false;
  const { name: added } = await importLibraryPattern(p);
  return selectByName(added);
}

export async function onDeviceConnected(deviceId: string): Promise<void> {
  startButtonEventNotifications(deviceId, (ev) => onButtonEvent(deviceId, ev))
    .catch((e) => console.error('[session] button event subscribe failed', deviceId, e));

  let info: DeviceInfo | undefined;
  try { info = (await syncCore(deviceId)).info; } catch (e) { console.warn('[session] core read failed', deviceId, e); }
  const others = connectedIds().filter((id) => id !== deviceId);
  const appCycling = get(cycleEnabled);
  const { secs, fade } = normalizedCycleSettings();

  // Firmware that can't say what it's playing: it takes on the app's pattern and cycle state.
  if (!info || (info.feat ?? 1) < PLAYING_STATE_FEAT || info.pat === undefined) {
    await syncPatternToAllDevices([deviceId]).catch((e) => console.error('[session] live push failed', e));
    await setCycleOnDevice(deviceId, appCycling, secs, fade).catch((e) => console.error('[session] cycle apply failed', e));
    scheduleLibrarySave(0);
    return;
  }

  const devCycling = info.cyc === 1;
  if (others.length > 0 || !info.pat) {
    // Joining others (or bringing nothing of its own): it takes on what the app is doing.
    if (appCycling) {
      // Everyone gets the list again: it now includes whatever this device holds.
      const list = await connectedCycleList();
      await applyCycleTo([deviceId, ...others], list);
    } else {
      await syncPatternToAllDevices([deviceId]).catch((e) => console.error('[session] live push failed', e));
      if (devCycling) await setCycleOnDevice(deviceId, false, secs, fade).catch(() => {});
    }
  } else if (devCycling) {
    // The only device, cycling: the app follows it.
    adoptCycleState(true, info.cyci, info.cycf);
  } else {
    // The only device, playing a pattern: the app takes it on.
    adoptCycleState(false);
    if (!(await takeOnDevicePattern(deviceId, info.pat))) {
      await syncPatternToAllDevices([deviceId]).catch((e) => console.error('[session] live push failed', e));
    }
  }
  scheduleLibrarySave(0);
}

// A device's button changed what it plays. Only that device changes; if it's the only one
// connected, the app follows it so the two still match.
async function onButtonEvent(deviceId: string, ev: string) {
  lastButtonEvent.set({ deviceId, event: ev, at: Date.now() });
  if (connectedIds().length !== 1 || connectedIds()[0] !== deviceId) return;
  let info: DeviceInfo;
  try { info = await getDeviceInfo(deviceId); } catch { return; }
  if (info.cyc === undefined) return; // older firmware: nothing to follow
  if (info.cyc === 1) { adoptCycleState(true, info.cyci, info.cycf); return; }
  adoptCycleState(false);
  if (info.pat) await takeOnDevicePattern(deviceId, info.pat);
}

// ---- The current pattern, kept in every device's library ----------------------------------

const SAVE_SETTLE_MS = 3000;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
let saving = false;
let saveAgain = false;
// What each device was last sent, so an unchanged pattern isn't written to its flash again.
const lastSaved = new Map<string, string>();
const fingerprint = (p: SerializedPattern) => JSON.stringify([p.meta?.name, p.meta?.output ?? 1, p.nodes]);

function scheduleLibrarySave(delayMs = SAVE_SETTLE_MS) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { void saveCurrentToLibraries(); }, delayMs);
}

async function saveCurrentToLibraries() {
  if (saving) { saveAgain = true; return; }
  const p = get(currentPattern);
  const name = p?.meta?.name;
  if (!p || !name || !p.nodes?.length) return;
  saving = true;
  try {
    const fp = fingerprint(p);
    const libs = get(deviceLibraries);
    for (const id of takingPatterns(connectedIds())) {
      if (lastSaved.get(id) === fp) continue;
      const theirs = (libs[id] ?? []).find((x) => x.meta?.name === name);
      if (theirs && fingerprint(theirs) === fp) { lastSaved.set(id, fp); continue; }
      try {
        await sendSinglePatternToDevice(id, p);
        lastSaved.set(id, fp);
        markSyncedLocally([id], p);
      } catch (e) {
        console.warn('[session] saving the current pattern to', id, 'failed:', e);
      }
    }
  } finally {
    saving = false;
    if (saveAgain) { saveAgain = false; scheduleLibrarySave(); }
  }
}

// Picked or edited: save it to the devices once things settle. Renamed (same id, new name):
// take the old name off them, or it would stay in their cycle as a separate pattern.
let lastId: string | undefined;
let lastName: string | undefined;
currentPattern.subscribe((p) => {
  const id = p?.meta?.id, name = p?.meta?.name;
  if (id && id === lastId && lastName && name && name !== lastName) {
    const old = lastName;
    for (const dev of takingPatterns(connectedIds())) {
      deletePatternOnDevice(dev, old)
        .then(() => markUnsyncedLocallyOn(dev, old))
        .catch((e) => console.warn('[session] removing renamed pattern failed', dev, e));
    }
  }
  lastId = id; lastName = name;
  if (p && connectedIds().length) scheduleLibrarySave();
});

// A device that leaves may come back with its library changed by someone else.
let prev = new Set<string>();
connectedDevices.subscribe((m) => {
  for (const id of prev) if (!m.has(id)) lastSaved.delete(id);
  prev = new Set(m.keys());
});
