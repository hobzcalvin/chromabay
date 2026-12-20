import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cancelWebConnect, connectFailure, connectWebDevice, webLinkClosed } from '../webBluetooth';

// A device as Chrome presents it: connect() stays pending until the device answers, however late.
let n = 0;
function fakeDevice() {
  const waiting: { resolve: (s: any) => void; reject: (e: any) => void }[] = [];
  const device = {
    id: `dev${n++}`,
    gatt: {
      connected: false,
      connect: vi.fn(() => new Promise<any>((resolve, reject) => { waiting.push({ resolve, reject }); })),
      disconnect: vi.fn(() => { device.gatt.connected = false; }),
    },
  };
  return {
    device,
    answer() { device.gatt.connected = true; for (const w of waiting.splice(0)) w.resolve(device.gatt); },
    fail(e: Error) { for (const w of waiting.splice(0)) w.reject(e); },
  };
}
const flush = () => vi.advanceTimersByTimeAsync(0);

describe('Web Bluetooth connect', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('resolves when the device answers, and keeps the link', async () => {
    const f = fakeDevice();
    const p = connectWebDevice(f.device, 1000);
    f.answer();
    await expect(p).resolves.toBe(f.device.gatt);
    await vi.advanceTimersByTimeAsync(5000);
    expect(f.device.gatt.connected).toBe(true);
  });

  it('cancels an attempt that times out, and lets go if it connects later anyway', async () => {
    const f = fakeDevice();
    const p = connectWebDevice(f.device, 1000).catch(connectFailure);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBe('timeout');
    expect(f.device.gatt.disconnect).toHaveBeenCalledTimes(1);
    f.answer();
    await flush();
    expect(f.device.gatt.connected).toBe(false);
  });

  it('an abandoned attempt resolving late does not close the link of the next one', async () => {
    const f = fakeDevice();
    const first = connectWebDevice(f.device, 1000).catch(connectFailure);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toBe('timeout');
    const second = connectWebDevice(f.device, 1000);
    f.answer(); // Chrome answers both
    await second;
    await flush();
    expect(f.device.gatt.connected).toBe(true);
  });

  it('can be cancelled while connecting', async () => {
    const f = fakeDevice();
    const p = connectWebDevice(f.device, 1000).catch(connectFailure);
    cancelWebConnect(f.device.id);
    expect(await p).toBe('cancelled');
    f.answer();
    await flush();
    expect(f.device.gatt.connected).toBe(false);
  });

  it('tells a device Chrome has forgotten from other failures', async () => {
    const f = fakeDevice();
    const p = connectWebDevice(f.device, 1000).catch(connectFailure);
    f.fail(new Error('Bluetooth Device is no longer in range.'));
    expect(await p).toBe('forgotten');
    const q = connectWebDevice(f.device, 1000).catch(connectFailure);
    f.fail(new Error('GATT Server is disconnected.'));
    expect(await q).toBe('other');
    webLinkClosed(f.device.id);
  });
});
