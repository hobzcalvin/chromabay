// The app's half of the device's owner (esp32/src/security.h, documentation/SECURITY.md): prove to
// a device that this app has its owner's key, take one, change what others may do, give it up. The
// link is passed in, so this is the same over Bluetooth and WiFi, and ble.ts can use it while
// connecting.
import { hexToBytes } from '@noble/curves/utils.js';
import { ACCESS } from './deviceAccess';
import { confirmedOwnerKey, fingerprint, localOwnerKey, signWith, type OwnerKey } from './ownerKey';

/** What the SECURITY characteristic reads as. */
export interface SecurityStatus {
  sec: number;    // 1 = it has an owner
  acc: number;    // what this connection may do (ACCESS)
  lvl: number;    // what everyone but the owner may do
  own: string;    // the owner's key, abbreviated
  nonce: string;
  res: string;    // the last request's result
  btn: number;    // its button's pin, -1 = none
  boot: number;   // the board's BOOT button, -1 = not usable
  ovr: number;    // seconds left of the override: someone is at the device
}

export interface SecurityLink {
  status(): Promise<SecurityStatus>;
  write(bytes: Uint8Array): Promise<void>;
}

/** The device has an owner who lets nobody else in, and it isn't this app's account. */
export class DeviceSecuredError extends Error {
  constructor(message: string, readonly buttons: { btn: number; boot: number }) { super(message); this.name = 'DeviceSecuredError'; }
}

const OP = { claim: 1, auth: 2, release: 3, reset: 4, level: 5 } as const;
const ANSWER_TIMEOUT_MS = 8000;
const CLOUD_TIMEOUT_MS = 6000; // the device drops an app that may do nothing after 20 s

/** What gets signed: this request, for this device, on this connection, for this key. */
export function signedMessage(op: number, arg: number, deviceId: string, nonce: string, pub: string): Uint8Array {
  const text = new TextEncoder();
  return Uint8Array.from([...text.encode('ChromaBay-sec-v1'), op, arg, ...text.encode(deviceId), ...hexToBytes(nonce), ...hexToBytes(pub)]);
}

const REFUSED: Record<string, string> = {
  owned: 'This device already has an owner.',
  badsig: 'The device didn’t accept this account’s key.',
  notauth: 'Only the device’s owner can do that.',
  closed: 'The device hasn’t seen anyone do that in the last 10 minutes. Its lights flash three times when it has.',
  store: 'The device couldn’t save that. Try again.',
  badreq: 'The device didn’t understand the request.',
};

/** Write a request and wait for the device's answer, which comes with a new challenge. */
async function ask(link: SecurityLink, make: (nonce: string) => Uint8Array): Promise<SecurityStatus> {
  const before = await link.status();
  await link.write(make(before.nonce));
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

const signed = (link: SecurityLink, op: number, arg: number, deviceId: string, key: OwnerKey) =>
  ask(link, (nonce) => Uint8Array.from([
    op, arg, ...(op === OP.claim ? hexToBytes(key.pub) : []), ...signWith(key, signedMessage(op, arg, deviceId, nonce, key.pub)),
  ]));

const within = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/**
 * On a device with an owner: be recognised as them if this app has their key, else carry on as
 * someone else. Throws DeviceSecuredError if its owner lets others do nothing.
 */
export async function unlock(link: SecurityLink, deviceId: string, name: string): Promise<void> {
  const st = await link.status();
  if (!st.sec || st.acc === ACCESS.everything) return;
  let key = await localOwnerKey();
  // Not the key we have: the account may have another one by now.
  if (!key || fingerprint(key) !== st.own) key = await within(confirmedOwnerKey(), CLOUD_TIMEOUT_MS) ?? key;
  if (key && fingerprint(key) === st.own) { await signed(link, OP.auth, 0, deviceId, key); return; }
  if (st.acc > ACCESS.nothing) return;
  throw new DeviceSecuredError(key
    ? `${name} belongs to a different account, which doesn’t let others use it.`
    : `${name} has an owner, who doesn’t let others use it. If that’s you, sign in (Settings) with an internet connection, then connect again.`, st);
}

/**
 * Say what everyone but the signed-in account may do. The first time, that makes the account the
 * device's owner, once its key is confirmed to be in the cloud; "everything" gives it up again.
 */
export async function setOthersMay(link: SecurityLink, deviceId: string, level: number): Promise<void> {
  const st = await link.status();
  if (!st.sec) {
    if (level < ACCESS.everything) await signed(link, OP.claim, level, deviceId, await confirmedOwnerKey());
    return;
  }
  const key = await localOwnerKey();
  if (!key) throw new Error('Sign in first.');
  if (level >= ACCESS.everything) await signed(link, OP.release, 0, deviceId, key);
  else await signed(link, OP.level, level, deviceId, key);
}

/** Remove whoever owns it, without their key: works while the device's override is open. */
export async function removeOwner(link: SecurityLink): Promise<void> {
  if ((await link.status()).sec) await ask(link, () => Uint8Array.from([OP.reset, 0]));
}
