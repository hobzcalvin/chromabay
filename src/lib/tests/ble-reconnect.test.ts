import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';

vi.mock('../deviceSession', () => ({ onDeviceConnected: async () => {} }));
vi.mock('@capacitor/core', async (orig) => {
  const m: any = await orig();
  return { ...m, Capacitor: { ...m.Capacitor, getPlatform: () => 'web', isNativePlatform: () => false } };
});

function webDevice(id: string) {
  const d: any = new EventTarget();
  Object.assign(d, { id, name: id, mode: 'ok' });
  d.gatt = {
    connected: false,
    connect: vi.fn(() => {
      if (d.mode === 'forgotten') return Promise.reject(new Error('Bluetooth Device is no longer in range.'));
      if (d.mode === 'silent') return new Promise(() => {});
      d.gatt.connected = true;
      return Promise.resolve(d.gatt);
    }),
    disconnect: vi.fn(() => { d.gatt.connected = false; }),
    getPrimaryService: async () => ({ getCharacteristic: async () => ({
      readValue: async () => new DataView(new ArrayBuffer(1)), writeValueWithResponse: async () => {},
    }) }),
  };
  d.drop = () => { d.gatt.connected = false; d.dispatchEvent(new Event('gattserverdisconnected')); };
  return d;
}
const arg = (d: any) => ({ deviceId: d.id, name: d.name, webDevice: d });

describe('reconnecting in a browser', () => {
  let ble: typeof import('../ble'), web: typeof import('../webBluetooth'), transport: typeof import('../transport');
  beforeEach(async () => {
    vi.resetModules(); vi.useFakeTimers();
    ble = await import('../ble'); web = await import('../webBluetooth');
    transport = await import('../transport');
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('a forgotten device is not retried, and comes back once the chooser has been open', async () => {
    const d = webDevice('A');
    await ble.connectToDevice(arg(d));
    d.mode = 'forgotten'; d.drop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(d.gatt.connect).toHaveBeenCalledTimes(2); // the connect, then one try
    expect(get(web.reconnectStopped)).toMatchObject({ name: 'A', reason: 'forgotten' });

    // Opened and closed without choosing: the scan is what matters.
    d.mode = 'ok';
    vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => { throw Object.assign(new Error('x'), { name: 'NotFoundError' }); } } });
    await ble.startScan(() => {}).catch(() => {});
    await vi.advanceTimersByTimeAsync(3000);
    expect(ble.isDeviceConnected('A')).toBe(true);
  });

  it('a device that does not answer holds up neither the reads of another nor a Disconnect', async () => {
    const a = webDevice('A'), b = webDevice('B');
    await ble.connectToDevice(arg(a));
    b.mode = 'silent';
    const connecting = ble.connectToDevice(arg(b)).catch((e) => web.connectFailure(e));
    await vi.advanceTimersByTimeAsync(100);
    const read = vi.fn();
    transport.getTransport('A').read(ble.LED_SERVICE_UUID, 'x').then(read);
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalled();
    await ble.disconnectFromDevice('B');
    expect(await connecting).toBe('cancelled');
    await vi.advanceTimersByTimeAsync(120_000);
    expect(b.gatt.connect).toHaveBeenCalledTimes(1);
  });

  it('two requests to connect the same device share one attempt', async () => {
    const d = webDevice('A');
    await Promise.all([ble.connectToDevice(arg(d)), ble.connectToDevice(arg(d))]);
    expect(d.gatt.connect).toHaveBeenCalledTimes(1);
  });
});
