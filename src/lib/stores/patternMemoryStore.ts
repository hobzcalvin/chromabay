// The editor's memory check: what the current pattern needs on each connected device against
// what that device has (patternMemory.ts). Measured in the WASM engine a moment after edits
// stop, for devices whose strip sizes are known and whose firmware reports "ph".
import { writable, get } from 'svelte/store';
import { flowNodes, flowEdges, nodeParameters, serializeCurrentPattern } from '$lib/flowStore';
import { connectedDevices, getConnectedDevicesList } from '$lib/stores/deviceStore';
import { deviceLayouts, shapeSize } from '$lib/stores/deviceLayoutStore';
import { stripAppOnlyParams } from '$lib/script/nodeParams';
import { measurePatternMemory, checkDeviceMemory, uniqueSizes, type DeviceMemoryCheck, type PatternMemory } from '$lib/patternMemory';

export interface DeviceMemoryRow {
  deviceId: string;
  name: string;
  check: DeviceMemoryCheck;
  nodes: PatternMemory['nodes'];
}

export const patternMemoryByDevice = writable<DeviceMemoryRow[]>([]);

const SETTLE_MS = 1200;

function measure(): void {
  const m = typeof window !== 'undefined' ? window.getWasmModule?.() : null;
  if (!m?._getHeapBytesInUse) { patternMemoryByDevice.set([]); return; }
  const devices = getConnectedDevicesList(get(connectedDevices)).filter((d) => typeof d.deviceInfo?.ph === 'number');
  if (!devices.length) { patternMemoryByDevice.set([]); return; }
  const pattern = stripAppOnlyParams(serializeCurrentPattern());
  const layouts = get(deviceLayouts);
  const rows: DeviceMemoryRow[] = [];
  for (const d of devices) {
    const sizes = uniqueSizes((layouts.find((r) => r.deviceId === d.deviceId)?.strips ?? []).map(shapeSize));
    if (!sizes.length) continue;
    const need = measurePatternMemory(m, pattern, sizes);
    const check = checkDeviceMemory(need, d.deviceInfo);
    if (check) rows.push({ deviceId: d.deviceId, name: d.name || d.deviceInfo?.name || d.deviceId, check, nodes: need.nodes });
  }
  patternMemoryByDevice.set(rows);
}

/** Keep patternMemoryByDevice current while the editor is open. Returns the stop function. */
export function watchPatternMemory(): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      try { measure(); } catch (e) { console.warn('[patternMemory] measure failed', e); }
    }, SETTLE_MS);
  };
  const unsubs = [flowNodes, flowEdges, nodeParameters, connectedDevices, deviceLayouts].map((s) => (s as any).subscribe(schedule));
  return () => {
    if (timer) clearTimeout(timer);
    unsubs.forEach((u: () => void) => u());
  };
}
