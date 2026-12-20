// Connecting over Web Bluetooth, around three things Chrome does (all measured on real boards,
// Chrome 149 on macOS):
//
// 1. It forgets a device about 3 minutes after last hearing it advertise, and a page can't listen
//    for advertisements. A connected device doesn't advertise. So once a link older than that
//    drops, connect() fails at once with "no longer in range", every time, with the device right
//    there, until the device chooser is opened again (which revives every device it hears, not
//    only the one picked). Retrying is pointless: 'forgotten'.
// 2. connect() never gives up. Left pending after our own timeout it connects whenever the device
//    next answers, with nothing in the app owning the link; the device takes one connection and
//    stops advertising, so it has vanished for everyone. So an attempt we give up on is cancelled.
// 3. A connect that overlaps that forgetting can hang, and then every connect and every chooser
//    in the page comes up empty. Only reloading the page clears it. We can't tell that from a
//    device that is off, so the message for 'timeout' offers the reload.
import { writable } from 'svelte/store';

export const WEB_CONNECT_TIMEOUT_MS = 12000;

export type ConnectFailure = 'forgotten' | 'timeout' | 'cancelled' | 'other';

export class BleConnectError extends Error {
  constructor(public reason: ConnectFailure, message: string) {
    super(message);
    this.name = 'BleConnectError';
  }
}

export function connectFailure(error: unknown): ConnectFailure {
  if (error instanceof BleConnectError) return error.reason;
  return /no longer in range/i.test(String((error as any)?.message ?? error)) ? 'forgotten' : 'other';
}

/** Set when automatic reconnecting has stopped for a device, for the UI to say what to do. */
export const reconnectStopped = writable<{ deviceId: string; name: string; reason: ConnectFailure } | null>(null);

type WebDevice = { id: string; gatt: { connect(): Promise<any>; disconnect(): void } };

const pending = new Map<string, { token: object; cancel: () => void }>();

/** Connect, or fail within the timeout leaving nothing pending behind. */
export function connectWebDevice(device: WebDevice, timeoutMs = WEB_CONNECT_TIMEOUT_MS): Promise<any> {
  cancelWebConnect(device.id);
  const token = {};
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (pending.get(device.id)?.token === token) pending.delete(device.id);
      fn();
    };
    const giveUp = (reason: ConnectFailure, message: string) => finish(() => {
      try { device.gatt.disconnect(); } catch { /* nothing to cancel */ }
      reject(new BleConnectError(reason, message));
    });
    const timer = setTimeout(() => giveUp('timeout', 'The device didn’t answer.'), timeoutMs);
    pending.set(device.id, { token, cancel: () => giveUp('cancelled', 'Connecting was cancelled.') });
    device.gatt.connect().then(
      (server) => {
        // Connected after we gave up: let go, unless a newer attempt is waiting for this link.
        if (settled) { if (!pending.has(device.id) && !owned.has(device.id)) device.gatt.disconnect(); return; }
        owned.add(device.id);
        finish(() => resolve(server));
      },
      (error) => finish(() => reject(
        connectFailure(error) === 'forgotten'
          ? new BleConnectError('forgotten', 'The browser has lost track of the device.')
          : error
      ))
    );
  });
}

// Devices whose current link the app knows about.
const owned = new Set<string>();

/** The link is gone, or being closed. */
export function webLinkClosed(deviceId: string): void { owned.delete(deviceId); }

/** Give up on a connect still in progress (Disconnect tapped while connecting, page closing). */
export function cancelWebConnect(deviceId: string): void { pending.get(deviceId)?.cancel(); }
export function cancelAllWebConnects(): void { for (const p of [...pending.values()]) p.cancel(); }
