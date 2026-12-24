// The app's half of the owner lock (esp32/src/security.h, documentation/SECURITY.md): prove to a
// secured device that this app has its owner's key, secure one, or stop securing it. The link is
// passed in, so this is the same over Bluetooth and WiFi, and ble.ts can use it while connecting.
import { hexToBytes } from '@noble/curves/utils.js';
import { confirmedOwnerKey, fingerprint, localOwnerKey, signWith, type OwnerKey } from './ownerKey';

/** Firmware level that can be secured. */
export const SECURITY_FEAT = 16;

/** What the SECURITY characteristic reads as. */
export interface SecurityStatus { sec: number; auth: number; own: string; nonce: string; res: string; btn: number }

export interface SecurityLink {
  status(): Promise<SecurityStatus>;
  write(bytes: Uint8Array): Promise<void>;
}

/** The device is secured, and not with a key this app has. `message` says what to do about it. */
export class DeviceSecuredError extends Error {
  constructor(message: string) { super(message); this.name = 'DeviceSecuredError'; }
}

const OP = { claim: 1, auth: 2, release: 3 } as const;
const ANSWER_TIMEOUT_MS = 8000;
const CLOUD_TIMEOUT_MS = 6000; // the device drops an app that hasn't proved itself after 20 s

/** What gets signed: this request, for this device, on this connection, for this key. */
export function signedMessage(op: number, deviceId: string, nonce: string, pub: string): Uint8Array {
  const head = new TextEncoder().encode('ChromaBay-sec-v1');
  const id = new TextEncoder().encode(deviceId);
  return Uint8Array.from([...head, op, ...id, ...hexToBytes(nonce), ...hexToBytes(pub)]);
}

const REFUSED: Record<string, string> = {
  owned: 'This device is already secured.',
  badsig: 'The device didn’t accept this account’s key.',
  notauth: 'This app hasn’t proved it owns the device.',
  store: 'The device couldn’t save that. Try again.',
  badreq: 'The device didn’t understand the request.',
};

async function request(link: SecurityLink, op: keyof typeof OP, deviceId: string, key: OwnerKey): Promise<SecurityStatus> {
  const before = await link.status();
  const sig = signWith(key, signedMessage(OP[op], deviceId, before.nonce, key.pub));
  await link.write(Uint8Array.from([OP[op], ...(op === 'claim' ? hexToBytes(key.pub) : []), ...sig]));
  // The device checks it in its own time, then answers with a new challenge.
  const end = Date.now() + ANSWER_TIMEOUT_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, 150));
    const now = await link.status();
    if (now.nonce !== before.nonce) {
      if (now.res !== 'ok') throw new Error(REFUSED[now.res] ?? 'The device refused.');
      return now;
    }
    if (Date.now() > end) throw new Error('The device didn’t answer.');
  }
}

const within = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/** Get into a secured device. Throws DeviceSecuredError if it isn't secured with a key of ours. */
export async function unlock(link: SecurityLink, deviceId: string, name: string): Promise<void> {
  const st = await link.status();
  if (!st.sec || st.auth) return;
  let key = await localOwnerKey();
  if (!key || fingerprint(key) !== st.own) key = await within(confirmedOwnerKey(), CLOUD_TIMEOUT_MS) ?? key;
  if (!key) {
    throw new DeviceSecuredError(`${name} is secured. Sign in (Settings) to the account that secured it, with an internet connection the first time, then connect again.`);
  }
  if (fingerprint(key) !== st.own) {
    throw new DeviceSecuredError(`${name} is secured by a different account. Sign in to that one, or reset its owner on the device itself: ${resetSteps(st.btn)}`);
  }
  await request(link, 'auth', deviceId, key);
}

/** Secure a device for the signed-in account. The key is confirmed to be in the cloud first. */
export async function secure(link: SecurityLink, deviceId: string): Promise<void> {
  const key = await confirmedOwnerKey();
  await request(link, 'claim', deviceId, key);
}

/** Let any app use the device again. */
export async function release(link: SecurityLink, deviceId: string): Promise<void> {
  const key = await localOwnerKey();
  if (!key) throw new Error('Sign in first.');
  await request(link, 'release', deviceId, key);
}

/** How to clear a device's owner without its account. `buttonPin` -1: it has no button. */
export function resetSteps(buttonPin: number | undefined): string {
  const cycles = 'turn its power on for about 4 seconds, then off, six times in a row. The lights flash three times when it’s done.';
  if (buttonPin == null || buttonPin < 0) return cycles;
  return `within 10 seconds of the lights coming on, hold its button until they flash (about 8 seconds), then let go. Or ${cycles}`;
}
