// How much heap a pattern will hold on a device, measured before it's sent.
//
// The operators are the same C++ on the ESP32 and in the app's WASM build, and both are 32-bit,
// so what an operator allocates in WASM is (to within allocator overhead) what it allocates on
// the device. For each node: create its operator, set its parameters, render it the way the
// device does (one instance, rendered at every strip's size in turn) for a few seconds of
// pattern time, and keep the peak of the WASM heap in use (getHeapBytesInUse, dlmalloc's count)
// over what it was before.
//
// The device reports what it has to spend in its info JSON: "heap" (free now) and "ph" (what
// its current pattern holds, which a new pattern replaces). See checkDeviceMemory for how the
// two compare.
import type { SerializedPattern, SerializedNode } from './patternSerializer';

type Wasm = {
  ccall: (name: string, ret: string | null, argTypes: string[], args: any[]) => any;
  _malloc: (n: number) => number;
  _free: (p: number) => void;
  _getHeapBytesInUse?: () => number;
  HEAPU8: Uint8Array;
};

export interface Size { width: number; height: number }

/** Bytes a node (or a pattern) needs: `build` once created with its parameters, `total` at its
 *  peak once it has rendered. */
export interface MemoryNeed { build: number; total: number }
export interface PatternMemory extends MemoryNeed { nodes: (MemoryNeed & { t: string })[] }

// ── Parameters, the way the app sets them on a WASM operator ───────────────────────────────

/** Set an operator's parameters by name (values as the editor stores them: numbers, '#rrggbb'
 *  colors, select indices, strings). `each` sees every parameter, set or not (the editor uses it
 *  for automation). */
export function setOperatorParams(
  m: Wasm, instanceId: number, operatorType: string,
  valueOf: (name: string) => unknown,
  each?: (index: number, info: { name: string; type: number }) => void,
): void {
  const count = m.ccall('getOperatorParameterCount', 'number', ['string'], [operatorType]);
  for (let i = 0; i < count; i++) {
    const json = m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], [operatorType, i]);
    if (typeof json !== 'string' || !json) continue;
    const info = JSON.parse(json);
    const value = valueOf(info.name) as any;
    if (value !== undefined) {
      switch (info.type) {
        case 0: // FLOAT
          m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [instanceId, i, parseFloat(value) || 0]);
          break;
        case 1: // INT
          m.ccall('setOperatorIntParameter', null, ['number', 'number', 'number'], [instanceId, i, parseInt(value) || 0]);
          break;
        case 2: // BOOL
          m.ccall('setOperatorBoolParameter', null, ['number', 'number', 'number'], [instanceId, i, value ? 1 : 0]);
          break;
        case 3: // COLOR
          if (typeof value === 'string' && value.startsWith('#') && value.length === 7) {
            const r = parseInt(value.substring(1, 3), 16) || 0;
            const g = parseInt(value.substring(3, 5), 16) || 0;
            const b = parseInt(value.substring(5, 7), 16) || 0;
            m.ccall('setOperatorColorParameter', null, ['number', 'number', 'number', 'number', 'number'], [instanceId, i, r, g, b]);
          }
          break;
        case 4: // SELECT — an enum: the integer option index, not the label.
          m.ccall('setOperatorIntParameter', null, ['number', 'number', 'number'], [instanceId, i, parseInt(value, 10) || 0]);
          break;
        case 5: // STRING — free text.
          m.ccall('setOperatorStringParameter', null, ['number', 'number', 'string'], [instanceId, i, String(value ?? '')]);
          break;
      }
    }
    each?.(i, info);
  }
}

// ── Measuring ───────────────────────────────────────────────────────────────────────────────

// Most operators allocate everything on their first frame; a few (Particles) grow toward a cap
// as they run. 40 frames of 100 ms (4 s of the pattern) gets those to where they stay.
const ROUNDS = 40;
const FRAME_MS = 100;

const cache = new Map<string, MemoryNeed>();
const CACHE_MAX = 400;

/** The heap one node needs on a device whose strips render at `sizes`. Cached: the same node
 *  with the same parameters at the same sizes needs the same memory. */
export function measureNodeMemory(m: Wasm, node: SerializedNode, sizes: Size[]): MemoryNeed {
  const key = JSON.stringify([node.t, node.p ?? {}, (node.i ?? -1) >= 0, (node.i2 ?? -1) >= 0, sizes.map((s) => `${s.width}x${s.height}`)]);
  const hit = cache.get(key);
  if (hit) return hit;
  const inUse = m._getHeapBytesInUse;
  if (!inUse || !sizes.length) return { build: 0, total: 0 };

  // The frame buffers belong to the device's renderer (its lanes), not to the pattern, so
  // they're allocated before the first reading. Inputs get a mid-gray frame so operators that
  // only work on lit pixels do their work.
  const maxPx = Math.max(...sizes.map((s) => s.width * s.height));
  const out = m._malloc(maxPx * 3);
  const in1 = node.i !== undefined && node.i >= 0 ? m._malloc(maxPx * 3) : 0;
  const in2 = node.i2 !== undefined && node.i2 >= 0 ? m._malloc(maxPx * 3) : 0;
  if (in1) m.HEAPU8.fill(128, in1, in1 + maxPx * 3);
  if (in2) m.HEAPU8.fill(128, in2, in2 + maxPx * 3);

  const p = node.p ?? {};
  const run = (measure: boolean, rounds: number): MemoryNeed => {
    const before = inUse();
    const id = m.ccall('createOperatorInstance', 'number', ['string'], [node.t]);
    if (id === -1) return { build: 0, total: 0 };
    try {
      setOperatorParams(m, id, node.t, (name) => p[name]);
      const build = Math.max(0, inUse() - before);
      let peak = build;
      let t = 1000;
      for (let round = 0; round < rounds; round++) {
        for (const s of sizes) {
          m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'],
            [id, in1, in2, out, s.width, s.height, t, FRAME_MS]);
          t += FRAME_MS;
          if (measure) peak = Math.max(peak, inUse() - before);
        }
      }
      return { build, total: peak };
    } finally {
      m.ccall('destroyOperatorInstance', null, ['number'], [id]);
    }
  };
  // Once unmeasured first: the engine sets up things of its own the first time something
  // renders at a size (shared tables and scratch it keeps for good). A device already has
  // those from earlier patterns; they aren't the pattern's.
  run(false, 2);
  const need = run(true, ROUNDS);
  m._free(out);
  if (in1) m._free(in1);
  if (in2) m._free(in2);

  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(key, need);
  return need;
}

/** What the device spends on each node besides its operator: the node record, its parameter
 *  values, the operator object's own header. Measured: a one-node Solid pattern holds 384 B on
 *  the device (emulator, pattern-heap) where its operator alone is 24 B in WASM. */
export const DEVICE_NODE_OVERHEAD = 360;

/** The heap a whole pattern needs on a device whose strips render at `sizes`. */
export function measurePatternMemory(m: Wasm, pattern: Pick<SerializedPattern, 'nodes'>, sizes: Size[]): PatternMemory {
  const nodes = (pattern.nodes ?? []).filter((n) => n && n.t && n.t !== 'output')
    .map((n) => {
      const op = measureNodeMemory(m, n, sizes);
      return { t: n.t, build: op.build + DEVICE_NODE_OVERHEAD, total: op.total + DEVICE_NODE_OVERHEAD };
    });
  return {
    build: nodes.reduce((a, n) => a + n.build, 0),
    total: nodes.reduce((a, n) => a + n.total, 0),
    nodes,
  };
}

/** The distinct canvas sizes a device's strips render at. */
export function uniqueSizes(sizes: Size[]): Size[] {
  const seen = new Set<string>();
  return sizes.filter((s) => {
    if (!(s.width > 0 && s.height > 0)) return false;
    const k = `${s.width}x${s.height}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

// ── Against a device ────────────────────────────────────────────────────────────────────────

/** Heap a device keeps free whatever the pattern: BLE/WiFi traffic, the MessagePack tree of a
 *  pattern being received, Sentry's reports, the WiFi stack's bursts. Field devices have run
 *  fine down to ~27 KB free; below ~10 KB the radio stacks start failing allocations. */
export const DEVICE_HEAP_RESERVE = 20 * 1024;

export interface DeviceMemoryCheck {
  /** 'over': the pattern won't fit; 'tight': it fits with less than 10% to spare. */
  state: 'ok' | 'tight' | 'over';
  need: number;
  /** What a pattern can have on this device: free heap + what the current pattern holds − reserve. */
  available: number;
  /** While the new pattern is built the old one is still in memory: its build has to fit in
   *  what's free now. */
  buildAvailable: number;
}

/**
 * Does a pattern that needs `need` fit on a device that reported `info`? Null when the device
 * doesn't report its pattern's heap ("ph", firmware from this change on): "heap" alone counts the
 * current pattern as used, so it can't say what a replacement would have.
 */
export function checkDeviceMemory(need: MemoryNeed, info: { heap?: number; ph?: number } | undefined): DeviceMemoryCheck | null {
  if (!info || typeof info.heap !== 'number' || typeof info.ph !== 'number') return null;
  const available = info.heap + info.ph - DEVICE_HEAP_RESERVE;
  const buildAvailable = info.heap - DEVICE_HEAP_RESERVE;
  const over = need.total > available || need.build > buildAvailable;
  const tight = !over && (need.total > available * 0.9 || need.build > buildAvailable * 0.9);
  return { state: over ? 'over' : tight ? 'tight' : 'ok', need: need.total, available, buildAvailable };
}

export function formatBytes(n: number): string {
  if (Math.abs(n) < 1024) return `${Math.round(n)} B`;
  return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
}
