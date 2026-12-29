// Session-wide Cycle mode. When ON, connected devices play their on-device libraries
// autonomously (each steps its stored patterns on the shared clock — see setCycleOnDevice).
// When OFF, the app drives: devices mirror the one current pattern (Live).
//
// This lives in a store (not the Patterns page) so that WYSIWYG holds everywhere: any
// single-pattern action — selecting/interacting/editing a pattern, or opening the Edit or
// Interact tabs — calls exitCycle(), so what you see is what the devices show.
//
// The mode and its settings are remembered across launches, so cycling devices that reconnect are
// joined, not stopped. With nothing connected nothing is cycling: the UI shows cycleActive. What a newly connected device does
// (take on the app's cycle, or hand the app its own) is decided in deviceSession.ts.
import { writable, derived, get } from 'svelte/store';
import { connectedDevices, getConnectedDevicesList } from './deviceStore';
import { deviceLibraries, libraryKnown, refreshDeviceLibraries } from './deviceLibraryStore';
import { setCycleOnDevice, sendCycleList, PLAYING_STATE_FEAT } from '$lib/ble';

const KEY = 'chromabay.cycle.v1';
function load(): { on: boolean; secs: number; fade: number } {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (v && typeof v === 'object') return { on: !!v.on, secs: Number(v.secs) || 30, fade: Number(v.fade) || 0 };
  } catch { /* no storage / bad JSON */ }
  return { on: false, secs: 30, fade: 5 };
}
const saved = typeof localStorage !== 'undefined' ? load() : { on: false, secs: 30, fade: 5 };

export const cycleEnabled = writable(saved.on);
/** Cycle is on and there's a device to do it. What the UI shows; cycleEnabled is the setting. */
export const cycleActive = derived([cycleEnabled, connectedDevices], ([on, devices]) => on && devices.size > 0);
export const cycleSeconds = writable(saved.secs);
// Seconds to dissolve one pattern into the next. 0 = cut.
export const cycleCrossfadeSeconds = writable(saved.fade);

if (typeof localStorage !== 'undefined') {
  const persist = () => {
    try {
      localStorage.setItem(KEY, JSON.stringify({ on: get(cycleEnabled), secs: get(cycleSeconds), fade: get(cycleCrossfadeSeconds) }));
    } catch { /* quota / private mode */ }
  };
  cycleEnabled.subscribe(persist);
  cycleSeconds.subscribe(persist);
  cycleCrossfadeSeconds.subscribe(persist);
}

// The device clamps a crossfade to half the interval (a fade as long as the interval never
// finishes before the next one starts), so clamp here too and write the clamped value back
// — otherwise the box would keep showing a number the devices aren't honouring.
export function normalizedCycleSettings() {
  const secs = Math.max(1, Math.floor(get(cycleSeconds) || 1));
  const fade = Math.min(Math.max(0, get(cycleCrossfadeSeconds) || 0), secs / 2);
  return { secs, fade };
}

/** Take on a device's cycle state without sending anything (it's already doing it). */
export function adoptCycleState(on: boolean, intervalMs?: number, crossfadeMs?: number) {
  if (on && intervalMs && intervalMs > 0) cycleSeconds.set(Math.max(1, Math.round(intervalMs / 1000)));
  if (on && crossfadeMs !== undefined && crossfadeMs >= 0) cycleCrossfadeSeconds.set(crossfadeMs / 1000);
  lastList = undefined; // it cycles by a list of its own
  cycleEnabled.set(on);
}

// The firmware orders names by their UTF-8 bytes (strcmp); sort the same way.
const enc = new TextEncoder();
function byteCompare(a: string, b: string): number {
  const x = enc.encode(a), y = enc.encode(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] - y[i];
  return x.length - y.length;
}

/**
 * The cycle every connected device should step through: every pattern any of them holds, in
 * name order. Each device gets the same list, so they agree on what plays in each slot; a device
 * missing one keeps showing its previous pattern for that slot instead of falling out of step.
 */
export async function connectedCycleList(): Promise<string[]> {
  await refreshDeviceLibraries().catch(() => {});
  const libs = get(deviceLibraries);
  const names = new Set<string>();
  for (const d of getConnectedDevicesList(get(connectedDevices))) {
    for (const p of libs[d.deviceId] ?? []) if (p.meta?.name) names.add(p.meta.name);
  }
  return [...names].sort(byteCompare);
}

let lastList: string | undefined; // the name list the devices were last sent
const featOf = (id: string) => get(connectedDevices).get(id)?.deviceInfo?.feat ?? 1;

/**
 * Set these devices cycling with the app's settings (or stop them). Turning it on sends the
 * shared name list first, so they start on the same pattern.
 */
export async function applyCycleTo(deviceIds: string[], list?: string[]) {
  const { secs, fade } = normalizedCycleSettings();
  const on = get(cycleEnabled);
  if (on && list === undefined) list = await connectedCycleList();
  if (on && list) lastList = list.join('\n');
  for (const id of deviceIds) {
    try {
      if (on && list && featOf(id) >= PLAYING_STATE_FEAT) await sendCycleList(id, list);
      await setCycleOnDevice(id, on, secs, fade);
    } catch (e) {
      console.error('[cycle] apply failed for', id, e);
    }
  }
}

/**
 * The devices' libraries changed while they cycle: send them the new name list, so a pattern
 * added joins the cycle and one removed doesn't leave a gap. No-op when nothing cycles or the
 * list is the same.
 */
export async function refreshCycleList() {
  if (!get(cycleActive)) return;
  const list = await connectedCycleList();
  const ids = getConnectedDevicesList(get(connectedDevices)).map((d) => d.deviceId).filter((id) => featOf(id) >= PLAYING_STATE_FEAT);
  // A device we couldn't read would have its own patterns dropped from its cycle: leave it be.
  if (!get(cycleActive) || !ids.every(libraryKnown) || list.join('\n') === lastList) return;
  lastList = list.join('\n');
  for (const id of ids) {
    try { await sendCycleList(id, list); } catch (e) { lastList = undefined; console.error('[cycle] list update failed for', id, e); }
  }
}

/** Push the current cycle state (on/off + interval + crossfade) to every connected device. */
export async function applyCycle() {
  const { secs, fade } = normalizedCycleSettings();
  cycleSeconds.set(secs);
  cycleCrossfadeSeconds.set(fade);
  await applyCycleTo(getConnectedDevicesList(get(connectedDevices)).map((d) => d.deviceId));
}

/** Leave Cycle mode (WYSIWYG). No-op if already off. */
export async function exitCycle() {
  if (!get(cycleEnabled)) return;
  cycleEnabled.set(false);
  await applyCycle();
}
