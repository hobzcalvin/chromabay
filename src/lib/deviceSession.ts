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
// device connects. A rename removes the old name from the devices.
import { get } from 'svelte/store';
import {
  getDeviceInfo, setCycleOnDevice, syncPatternToAllDevices, sendSinglePatternToDevice,
  readCurrentPatternFromDevice, deletePatternOnDevice, startButtonEventNotifications,
  PLAYING_STATE_FEAT, type DeviceInfo,
} from './ble';
import { syncCore } from './deviceSync';
import { connectedDevices, getConnectedDevicesList } from './stores/deviceStore';
import { deviceLibraries, markSyncedLocally, markUnsyncedLocallyOn, savingToDevices } from './stores/deviceLibraryStore';
import { patterns, currentPattern, importLibraryPattern, loadPatterns, setForkRenameHook } from './stores/patternsStore';
import { cycleEnabled, adoptCycleState, applyCycleTo, connectedCycleList, normalizedCycleSettings, refreshCycleList } from './stores/cycleStore';
import { storedKey } from './devicePattern';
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
// What each device was last sent, per name, so an unchanged pattern isn't written to its flash again.
const lastSaved = new Map<string, Map<string, string>>();
// Patterns edited since the last save, by id: moving on to another pattern before the save must
// not leave the old version on the devices.
const edited = new Set<string>();

function scheduleLibrarySave(delayMs = SAVE_SETTLE_MS) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = undefined; void saveCurrentToLibraries(); }, delayMs);
  const id = get(currentPattern)?.meta?.id;
  savingToDevices.set(new Set(id ? [...edited, id] : edited));
}

async function saveCurrentToLibraries() {
  if (saving) { saveAgain = true; return; }
  const cur = get(currentPattern);
  const todo = get(patterns).filter((p) => p.meta?.id && p.meta.id !== cur?.meta?.id && edited.has(p.meta.id));
  if (cur) todo.push(cur);
  edited.clear();
  saving = true;
  let namesChanged = false;
  try {
    for (const id of connectedIds()) {
      const sent = lastSaved.get(id) ?? new Map<string, string>();
      lastSaved.set(id, sent);
      for (const p of todo) {
        const name = p.meta?.name;
        if (!name || !p.nodes?.length) continue;
        const key = storedKey(p);
        if (sent.get(name) === key) continue;
        const theirs = (get(deviceLibraries)[id] ?? []).find((x) => x.meta?.name === name);
        if (theirs && storedKey(theirs) === key) { sent.set(name, key); continue; }
        try {
          await sendSinglePatternToDevice(id, p);
          sent.set(name, key);
          markSyncedLocally([id], p);
          if (!theirs) namesChanged = true;
        } catch (e) {
          console.warn('[session] saving', name, 'to', id, 'failed:', e);
        }
      }
    }
    if (namesChanged) await refreshCycleList();
  } finally {
    saving = false;
    if (saveAgain) { saveAgain = false; scheduleLibrarySave(); }
    else if (!saveTimer) savingToDevices.set(new Set());
  }
}

// A renamed pattern's old name would stay in the devices' cycle as a separate pattern: take it off
// (unless another pattern in My Patterns has that name).
function removeOldName(old: string) {
  if (get(patterns).some((p) => p.meta?.name === old)) return;
  for (const dev of connectedIds()) {
    lastSaved.get(dev)?.delete(old);
    deletePatternOnDevice(dev, old)
      .then(() => markUnsyncedLocallyOn(dev, old))
      .catch((e) => console.warn('[session] removing renamed pattern failed', dev, e));
  }
}
setForkRenameHook(removeOldName); // a renamed import gets a new id, which looks like a switch below

// Picked or edited: save it to the devices once things settle. Renamed: same id, new name.
let lastId: string | undefined;
let lastName: string | undefined;
let lastKey: string | undefined;
currentPattern.subscribe((p) => {
  const id = p?.meta?.id, name = p?.meta?.name;
  const key = p ? storedKey(p) : undefined;
  const connected = connectedIds().length > 0;
  if (id && id === lastId) {
    if (lastName && name && name !== lastName) removeOldName(lastName);
    if (connected && (key !== lastKey || name !== lastName)) edited.add(id);
  } else if (name) {
    // Newly picked: check the device's list again, it may have been removed there since.
    for (const sent of lastSaved.values()) sent.delete(name);
  }
  lastId = id; lastName = name; lastKey = key;
  if (p && connected) scheduleLibrarySave();
});

// A device that leaves may come back with its library changed by someone else.
let prev = new Set<string>();
connectedDevices.subscribe((m) => {
  for (const id of prev) if (!m.has(id)) lastSaved.delete(id);
  prev = new Set(m.keys());
});
