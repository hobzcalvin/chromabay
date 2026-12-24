// The key that proves a secured device is yours (documentation/SECURITY.md): one ECDSA P-256 pair
// per account. The device stores the public half; the app signs the device's challenge with the
// private one.
//
// Losing it locks the user out of every device they secured, so:
//  - it's made once per account, the first time an app signs in, not when it's first needed: every
//    signed-in app then already holds it, and can use it with no internet;
//  - the cloud's copy decides. The insert never overwrites, and is read back, so two apps that
//    both make one at the same moment end up with the same;
//  - nothing is ever secured with a key the cloud hasn't confirmed (confirmedOwnerKey);
//  - it's fetched again on sign-in, at start, when the network or the app comes back, and whenever
//    a device doesn't accept the one here (deviceSecurity.ts).
//
// @noble/curves rather than crypto.subtle, which browsers only offer on https pages.
import { p256 } from '@noble/curves/nist.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';
import { get, writable } from 'svelte/store';
import { Preferences } from '@capacitor/preferences';
import { Capacitor } from '@capacitor/core';
import { supabase } from './supabase';
import { authUser } from './stores/authStore';

export interface OwnerKey { uid: string; priv: string; pub: string } // hex; pub is X | Y, 64 bytes

const browser = typeof window !== 'undefined'; // ($app/environment doesn't exist in the tests)
const STORAGE_KEY = 'ownerKey';
const TABLE = 'account_keys';

const storage = Capacitor.getPlatform() === 'web'
  ? {
      async get(o: { key: string }) { return { value: localStorage.getItem(o.key) }; },
      async set(o: { key: string; value: string }) { localStorage.setItem(o.key, o.value); },
      async remove(o: { key: string }) { localStorage.removeItem(o.key); },
    }
  : Preferences;

export const ownerKey = writable<OwnerKey | null>(null);

/** What a device reports of its owner's key ("own"). */
export const fingerprint = (k: { pub: string }): string => k.pub.slice(0, 16);

const publicHalf = (priv: Uint8Array): string => bytesToHex(p256.getPublicKey(priv, false).slice(1));

export function makeKeyPair(): { priv: string; pub: string } {
  const priv = p256.utils.randomSecretKey();
  return { priv: bytesToHex(priv), pub: publicHalf(priv) };
}

/** r | s over SHA-256 of the message, as the firmware checks it. */
export function signWith(key: { priv: string }, message: Uint8Array): Uint8Array {
  return p256.sign(message, hexToBytes(key.priv), { prehash: true, format: 'compact' });
}

function valid(k: any): k is OwnerKey {
  try {
    return typeof k?.uid === 'string' && /^[0-9a-f]{64}$/.test(k.priv) && k.pub === publicHalf(hexToBytes(k.priv));
  } catch { return false; }
}

async function keep(k: OwnerKey): Promise<void> {
  ownerKey.set(k);
  await storage.set({ key: STORAGE_KEY, value: JSON.stringify(k) }).catch((e) => console.warn('[owner-key] not saved here:', e));
}

let loaded: Promise<OwnerKey | null> | null = null;
/** The key this app holds, signed in or not (a session can't be renewed offline; the key still works). */
export async function localOwnerKey(): Promise<OwnerKey | null> {
  loaded ??= (async () => {
    try {
      const { value } = await storage.get({ key: STORAGE_KEY });
      const k = value ? JSON.parse(value) : null;
      if (valid(k) && !get(ownerKey)) ownerKey.set(k);
    } catch { /* unreadable: the cloud has it */ }
    return get(ownerKey);
  })();
  await loaded;
  // Signed in to another account since: that one's key isn't here yet, and this isn't it.
  const k = get(ownerKey), user = get(authUser);
  return k && user && !user.is_anonymous && user.id !== k.uid ? null : k;
}

async function readCloud(uid: string): Promise<OwnerKey | null> {
  const { data, error } = await supabase!.from(TABLE).select('private_key,public_key').eq('user_id', uid).maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;
  const k = { uid, priv: data.private_key, pub: data.public_key };
  if (!valid(k)) throw new Error('the account’s device key is damaged');
  return k;
}

let running: { uid: string; p: Promise<OwnerKey> } | null = null;
/**
 * The signed-in account's key, confirmed by the cloud just now: fetched, or made and stored there
 * if the account has none. Throws when signed out or offline.
 */
export function confirmedOwnerKey(): Promise<OwnerKey> {
  const user = get(authUser);
  if (!supabase || !user || user.is_anonymous) return Promise.reject(new Error('Sign in first.'));
  const uid = user.id;
  if (running?.uid === uid) return running.p;
  const p = (async () => {
    const here = await localOwnerKey();
    let k = await readCloud(uid);
    if (!k) {
      // This app's own copy for the account goes back up if the cloud somehow lost it.
      const mine = here?.uid === uid ? here : makeKeyPair();
      const { error } = await supabase!.from(TABLE).upsert(
        { user_id: uid, private_key: mine.priv, public_key: mine.pub },
        { onConflict: 'user_id', ignoreDuplicates: true },
      );
      if (error) throw new Error(error.message);
      k = await readCloud(uid); // whoever got there first
      if (!k) throw new Error('the account’s device key could not be stored');
    }
    if (get(authUser)?.id === uid) await keep(k); // not if they signed out meanwhile
    return k;
  })().finally(() => { if (running?.p === p) running = null; });
  running = { uid, p };
  return p;
}

export async function forgetLocalOwnerKey(): Promise<void> {
  await localOwnerKey(); // or a load still under way would bring it back
  ownerKey.set(null);
  await storage.remove({ key: STORAGE_KEY }).catch(() => {});
}

// --- Keeping it in sync ---
let retry: ReturnType<typeof setTimeout> | null = null;
let failures = 0;
function pull(): void {
  if (retry) { clearTimeout(retry); retry = null; }
  const user = get(authUser);
  if (!user || user.is_anonymous) return;
  confirmedOwnerKey().then(
    () => { failures = 0; },
    (e) => {
      console.warn('[owner-key] sync failed:', e?.message ?? e);
      retry = setTimeout(pull, Math.min(300_000, 5000 * 2 ** failures++));
    },
  );
}

if (browser) {
  void localOwnerKey();
  if (supabase) {
    let lastUid: string | null = null;
    authUser.subscribe((u) => {
      const uid = u?.id ?? null;
      if (uid && uid !== lastUid) { failures = 0; pull(); }
      lastUid = uid;
    });
    // Only an actual sign-out: a session that merely couldn't be renewed keeps the key.
    supabase.auth.onAuthStateChange((event) => { if (event === 'SIGNED_OUT') void forgetLocalOwnerKey(); });
    window.addEventListener('online', pull);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pull(); });
  }
}
