import { describe, test, expect, beforeAll } from 'vitest';
import { loadWasmModule, type WasmModule } from './harness/loadWasm';
import { measureNodeMemory, measurePatternMemory, checkDeviceMemory, uniqueSizes, DEVICE_HEAP_RESERVE, DEVICE_NODE_OVERHEAD } from '../patternMemory';

let m: WasmModule;
beforeAll(async () => { m = await loadWasmModule(); });

describe('pattern memory', () => {
  test('the WASM build reports the heap in use, and it follows malloc/free', () => {
    const a = m._getHeapBytesInUse();
    const p = m._malloc(10000);
    expect(m._getHeapBytesInUse() - a).toBeGreaterThanOrEqual(10000);
    m._free(p);
    expect(m._getHeapBytesInUse()).toBe(a);
  });

  test('a solid node holds little; a Fluid node holds its grids, more on a bigger canvas', () => {
    const solid = measureNodeMemory(m, { t: 'solid', o: 0 }, [{ width: 16, height: 16 }]);
    const small = measureNodeMemory(m, { t: 'fluid', o: 0, p: { rain: 1 } }, [{ width: 16, height: 16 }]);
    const big = measureNodeMemory(m, { t: 'fluid', o: 0, p: { rain: 1 } }, [{ width: 32, height: 32 }]);
    console.log('[pattern-memory] solid', solid, 'fluid 16x16', small, 'fluid 32x32', big);
    expect(solid.total).toBeLessThan(1024);
    expect(small.total).toBeGreaterThan(solid.total + 1024);
    expect(big.total).toBeGreaterThan(small.total * 2);
    // The operator is gone once measured: what's left is the engine's table of instances,
    // which grows a little with every new instance id.
    measureNodeMemory(m, { t: 'fluid', o: 0, p: { rain: 2 } }, [{ width: 20, height: 20 }]);
    const before = m._getHeapBytesInUse();
    measureNodeMemory(m, { t: 'fluid', o: 0, p: { rain: 3 } }, [{ width: 20, height: 20 }]);
    expect(m._getHeapBytesInUse() - before).toBeLessThan(1024);
  });

  test('agrees with what the firmware reports for the same pattern (esp32 emulator, pattern-heap)', () => {
    // The emulator's default 64-LED strip. The firmware reported ph 384 B for a one-node Solid
    // pattern and 4036 B for Fluid {rain:1}; its own reading moves by a few hundred bytes
    // (other traffic in the same frame), and the two allocators differ a little.
    const fluid = measurePatternMemory(m, { nodes: [{ t: 'fluid', o: 0, p: { rain: 1 } }] }, [{ width: 64, height: 1 }]);
    const solid = measurePatternMemory(m, { nodes: [{ t: 'solid', o: 0, p: { value: 32 } }] }, [{ width: 64, height: 1 }]);
    console.log('[pattern-memory] 64x1 fluid', fluid.total, 'solid', solid.total);
    expect(Math.abs(solid.total - 384)).toBeLessThan(128);
    expect(Math.abs(fluid.total - 4036)).toBeLessThan(4036 * 0.25);
  });

  test('operators that grow as they run are measured at their size after a few seconds', () => {
    // Particles adds to its pool as it runs (0.9 KB after a frame, 4.4 KB after ~4 s at 16x16).
    const p = measureNodeMemory(m, { t: 'particles', o: 0 }, [{ width: 16, height: 16 }]);
    expect(p.total).toBeGreaterThan(4000);
  });

  test('uniqueSizes drops repeats and empty canvases', () => {
    expect(uniqueSizes([{ width: 60, height: 1 }, { width: 60, height: 1 }, { width: 0, height: 4 }, { width: 8, height: 8 }]))
      .toEqual([{ width: 60, height: 1 }, { width: 8, height: 8 }]);
  });

  test('against a device: free heap plus what its pattern holds, less the reserve', () => {
    expect(checkDeviceMemory({ build: 1000, total: 5000 }, { heap: 50000 })).toBeNull(); // old firmware: no "ph"
    const ok = checkDeviceMemory({ build: 1000, total: 5000 }, { heap: 50000, ph: 4000 })!;
    expect(ok.state).toBe('ok');
    expect(ok.available).toBe(54000 - DEVICE_HEAP_RESERVE);
    // Replacing a big pattern frees what it holds…
    expect(checkDeviceMemory({ build: 1000, total: 40000 }, { heap: 25000, ph: 40000 })!.state).toBe('ok');
    // …but a new pattern's build happens while the old one is still there.
    expect(checkDeviceMemory({ build: 10000, total: 40000 }, { heap: 25000, ph: 40000 })!.state).toBe('over');
    expect(checkDeviceMemory({ build: 1000, total: 60000 }, { heap: 50000, ph: 4000 })!.state).toBe('over');
    expect(checkDeviceMemory({ build: 1000, total: 32000 }, { heap: 50000, ph: 4000 })!.state).toBe('tight');
  });
});
