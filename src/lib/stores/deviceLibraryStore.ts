// What patterns each connected device holds in its on-device library, pulled via LIBRARY_DUMP
// (see pullDeviceLibrary). Best-effort + resilient to reconnects:
//  - retries an empty pull (right after a (re)connect the link isn't ready and the dump comes
//    back empty — that's NOT the same as an empty device);
//  - keeps the last-known snapshot across a disconnect blip, so counts don't collapse to
//    "0 synced / No stored patterns" when a device drops and comes back;
//  - counts only CONNECTED devices (stale snapshots for disconnected ones are ignored).
import { writable, get } from 'svelte/store';
import { getDeviceInfo } from '$lib/ble';
import { syncLibrary } from '$lib/deviceSync';
import { connectedDevices, getConnectedDevicesList } from './deviceStore';
import type { SerializedPattern } from '$lib/patternSerializer';
import { playedKey } from '$lib/devicePattern';

// deviceId -> the patterns stored on that device (may include stale entries for devices that
// have since disconnected; consumers scope to the connected set — see deviceStateOf).
export const deviceLibraries = writable<Record<string, SerializedPattern[]>>({});
export const deviceLibrariesLoading = writable(false);

// Firmware before feature level 6 sends LIBRARY_DUMP from one blocking loop (level 5 paced it,
// level 6 also kept brightness applying during a sync). On those devices a dump freezes the
// lights and leaves brightness writes unapplied for seconds or longer, and the Patterns page
// used to start one on every visit: "go to Patterns, come back, the brightness slider does
// nothing". Such devices are only dumped when someone asks (Per Device → Load list).
export const SAFE_DUMP_FEAT = 6;
/** Connected devices whose library we didn't pull automatically because of old firmware. */
export const libraryHeldBack = writable<Set<string>>(new Set());

async function featOf(deviceId: string): Promise<number | undefined> {
  const known = get(connectedDevices).get(deviceId)?.deviceInfo?.feat;
  if (typeof known === 'number') return known;
  try { return (await getDeviceInfo(deviceId)).feat ?? 1; } catch { return undefined; }
}

let inFlight: Promise<void> | null = null;

/** Patterns (by id) on their way to the devices by themselves: picked or edited moments ago. */
export const savingToDevices = writable<Set<string>>(new Set());

// What the app changed on a device while its list was being read (name → pattern, null = removed).
// The read may have passed that pattern already, so its older answer must not win.
const changedDuringRead = new Map<string, Map<string, SerializedPattern | null>>();
function applyChanges(lib: SerializedPattern[], changes: Map<string, SerializedPattern | null>): SerializedPattern[] {
  const out = lib.filter((p) => !changes.has(p.meta?.name ?? ''));
  for (const p of changes.values()) if (p) out.push(p);
  return out;
}
// Devices whose last pull completed and was genuinely empty. Without this an empty library
// looked like "never pulled", so every Patterns-page visit dumped that device again.
const pulledEmpty = new Set<string>();
// Devices whose list here holds only what we pushed: we have never read what else they store.
const onlyPushed = new Set<string>();

/** Do we know everything this device stores? */
export function libraryKnown(deviceId: string): boolean {
  if (pulledEmpty.has(deviceId)) return true;
  return !onlyPushed.has(deviceId) && (get(deviceLibraries)[deviceId]?.length ?? 0) > 0;
}

// A brief reconnect blip can't have changed a device's library, but a LONGER absence might
// (someone re-synced it, it was cleared, etc.). Track when each device dropped so refresh
// re-dumps only after it's been gone longer than this; a quick blip keeps the cache.
const STALE_RECONNECT_MS = 30_000;
const disconnectedAt: Record<string, number> = {};
let prevConnected = new Set<string>();
connectedDevices.subscribe((map) => {
  const cur = new Set(map.keys());
  const now = Date.now();
  for (const id of prevConnected) if (!cur.has(id)) disconnectedAt[id] = now; // just dropped
  prevConnected = cur;
});

async function pullWithRetry(deviceId: string, fallback: SerializedPattern[], force = false): Promise<SerializedPattern[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      // deviceSync answers from the saved copy when the device says its library hasn't changed
      // (firmware feat >= 9), and otherwise dumps it, queued behind the device's other reads.
      const { patterns, complete } = await syncLibrary(deviceId, { force: force || attempt > 0 });
      if (patterns.length > 0) { onlyPushed.delete(deviceId); return patterns; } // got real data
      // The device finished its listing and it was empty: that IS the answer. Retrying it
      // only asked again — three dumps and ~3 s of waiting on every Patterns-page visit.
      if (complete) { onlyPushed.delete(deviceId); pulledEmpty.add(deviceId); return []; }
      // Heard nothing (link not ready just after a (re)connect, or a dropped sentinel).
    } catch (e) {
      console.warn('[deviceLibrary] pull attempt failed for', deviceId, e);
    }
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1500));
  }
  // Still nothing after retries → keep the last-known snapshot rather than wiping good counts
  // on a transient failure.
  return fallback.length ? fallback : [];
}

/**
 * Refresh connected devices' libraries. A device's on-board library doesn't change while
 * we're merely disconnected, so by default we DON'T re-dump a device we already have a
 * snapshot for — a few-second reconnect blip keeps the cached list (no wasteful re-dump).
 * We only pull devices we've never seen. Pass { force: true } to re-dump everything (after
 * we changed a device's library via sync/remove, or an explicit user refresh).
 */
export function refreshDeviceLibraries(opts: { force?: boolean; only?: string[] } = {}): Promise<void> {
  // One at a time; a caller during a refresh gets that one's result, not an unfinished list. A
  // forced one asks for a fresh read, so it runs after.
  if (opts.force && inFlight) return inFlight.catch(() => {}).then(() => refreshDeviceLibraries(opts));
  inFlight ??= refresh(opts).finally(() => { inFlight = null; });
  return inFlight;
}

async function refresh(opts: { force?: boolean; only?: string[] }): Promise<void> {
  deviceLibrariesLoading.set(true);
  try {
    const list = getConnectedDevicesList(get(connectedDevices));
    const prev = get(deviceLibraries);
    const heldBack = new Set(get(libraryHeldBack));
    for (const d of list) {
      if (opts.only && !opts.only.includes(d.deviceId)) continue;
      // Old firmware: dump only when this device was asked for by name (opts.only).
      const feat = await featOf(d.deviceId);
      if (!opts.only && feat !== undefined && feat < SAFE_DUMP_FEAT) {
        heldBack.add(d.deviceId);
        continue;
      }
      heldBack.delete(d.deviceId);
      const have = prev[d.deviceId];
      const away = disconnectedAt[d.deviceId];
      const staleReconnect = away != null && Date.now() - away > STALE_RECONNECT_MS;
      delete disconnectedAt[d.deviceId]; // consume — it's connected now
      // Keep the cache for a device we already know, UNLESS forced or it was gone long enough
      // that its library might have changed.
      const known = libraryKnown(d.deviceId);
      if (!opts.force && known && !staleReconnect) continue;
      pulledEmpty.delete(d.deviceId);
      const changes = new Map<string, SerializedPattern | null>();
      changedDuringRead.set(d.deviceId, changes);
      try {
        const lib = await pullWithRetry(d.deviceId, have ?? [], opts.force);
        deviceLibraries.update((libs) => ({ ...libs, [d.deviceId]: applyChanges(lib, changes) }));
      } finally {
        changedDuringRead.delete(d.deviceId);
      }
    }
    libraryHeldBack.set(heldBack);
  } finally {
    deviceLibrariesLoading.set(false);
  }
}

// Optimistically record that `pattern` was just pushed into these devices' libraries, so the
// device buttons update INSTANTLY without a full LIBRARY_DUMP re-pull (which is slow and
// made the sync button feel unresponsive). Only call for devices whose push actually
// succeeded. Replaces the copy with the same name, or adds it; a real re-dump later reconciles.
export function markSyncedLocally(deviceIds: Iterable<string>, pattern: SerializedPattern): void {
  const name = pattern.meta?.name;
  if (!name) return;
  deviceLibraries.update((libs) => {
    const next = { ...libs };
    for (const id of deviceIds) {
      if (!next[id]?.length && !pulledEmpty.has(id)) onlyPushed.add(id);
      changedDuringRead.get(id)?.set(name, pattern);
      const lib = next[id] ?? [];
      next[id] = lib.some((p) => p.meta?.name === name)
        ? lib.map((p) => (p.meta?.name === name ? pattern : p))
        : [...lib, pattern];
    }
    return next;
  });
}

// Optimistically drop a pattern (by name) from every device's cached library — mirror of the
// above for deletes, so counts fall to 0 immediately.
export function markUnsyncedLocally(name: string): void {
  deviceLibraries.update((libs) => {
    const next: Record<string, SerializedPattern[]> = {};
    for (const [id, lib] of Object.entries(libs)) next[id] = lib.filter((p) => p.meta?.name !== name);
    return next;
  });
}

// Optimistically drop ONE pattern from ONE device's cached library (instant UI feedback on a
// per-device delete). We deliberately DON'T follow a delete with a full re-dump: the dump is
// lossy over BLE (dropped notifications → fewer patterns come back), so re-dumping would make
// the whole list collapse to an undercount. Trust the optimistic edit; the write is reliable.
export function markUnsyncedLocallyOn(deviceId: string, name: string): void {
  deviceLibraries.update((libs) => {
    const lib = libs[deviceId];
    changedDuringRead.get(deviceId)?.set(name, null);
    if (!lib) return libs;
    return { ...libs, [deviceId]: lib.filter((p) => p.meta?.name !== name) };
  });
}

// Optimistically empty ONE device's cached library (per-device "Delete all").
export function clearDeviceLibraryLocally(deviceId: string): void {
  const reading = changedDuringRead.get(deviceId);
  for (const p of get(deviceLibraries)[deviceId] ?? []) if (p.meta?.name) reading?.set(p.meta.name, null);
  deviceLibraries.update((libs) => ({ ...libs, [deviceId]: [] }));
}

/** Where a pattern stands on the given (connected) devices: some hold an older version, some don't
 *  have it, or all hold it as it is now. Unknown while `loading` a list that could have it. */
export function deviceStateOf(
  libs: Record<string, SerializedPattern[]>,
  pattern: SerializedPattern,
  connectedIds: Iterable<string>,
  loading = false,
): 'older' | 'missing' | 'current' | 'unknown' {
  let missing = false, unknown = false;
  for (const id of connectedIds) {
    const theirs = (libs[id] ?? []).find((p) => p.meta?.name === pattern.meta?.name);
    if (!theirs) { if (loading && !libraryKnown(id)) unknown = true; else missing = true; }
    else if (playedKey(theirs) !== playedKey(pattern)) return 'older';
  }
  return unknown ? 'unknown' : missing ? 'missing' : 'current';
}
