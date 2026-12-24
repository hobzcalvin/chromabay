import { beforeEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { p256 } from '@noble/curves/nist.js';
import { bytesToHex, hexToBytes } from '@noble/curves/utils.js';

// The account's row in the cloud, with the rules of the real table: insert-only, one per user.
const cloud = vi.hoisted(() => ({
  rows: new Map<string, { private_key: string; public_key: string }>(), offline: false, reads: 0, delay: 0,
  auth: [] as ((event: string) => void)[],
}));
vi.mock('../supabase', () => {
  const answer = async <T,>(f: () => T) => {
    if (cloud.delay) await new Promise((r) => setTimeout(r, cloud.delay));
    return cloud.offline ? { data: null, error: { message: 'offline' } } : { data: f(), error: null };
  };
  return { supabase: {
    auth: { onAuthStateChange: (f: any) => { cloud.auth.push(f); } },
    from: () => ({
      select: () => ({ eq: (_: string, uid: string) => ({ maybeSingle: () => { cloud.reads++; return answer(() => cloud.rows.get(uid) ?? null); } }) }),
      upsert: (r: any, o: any) => answer(() => {
        expect(o).toMatchObject({ onConflict: 'user_id', ignoreDuplicates: true });
        if (!cloud.rows.has(r.user_id)) cloud.rows.set(r.user_id, { private_key: r.private_key, public_key: r.public_key });
      }),
    }),
  } };
});
vi.mock('../stores/authStore', async () => {
  const { writable } = await import('svelte/store');
  return { authUser: writable(null) };
});

const ID = '0123456789ab';

/** A device's side of the lock, as security.h does it. */
function fakeDevice() {
  const d = {
    owner: '', authed: false, nonce: '', res: '', n: 0, requests: 0,
    renew() { d.nonce = (++d.n).toString(16).padStart(32, '0'); },
    link: {
      status: async () => ({ sec: d.owner ? 1 : 0, auth: d.authed ? 1 : 0, own: d.owner.slice(0, 16), nonce: d.nonce, res: d.res, btn: 42 }),
      write: async (b: Uint8Array) => {
        d.requests++;
        const op = b[0], pub = op === 1 ? bytesToHex(b.slice(1, 65)) : d.owner, sig = b.slice(-64);
        const m = new Uint8Array([...new TextEncoder().encode('ChromaBay-sec-v1'), op, ...new TextEncoder().encode(ID), ...hexToBytes(d.nonce), ...hexToBytes(pub)]);
        expect(m.length).toBe(109);
        const ok = p256.verify(sig, m, hexToBytes('04' + pub), { prehash: true, lowS: false });
        d.res = !ok ? 'badsig' : op === 1 && d.owner ? 'owned' : 'ok';
        if (d.res === 'ok') { if (op === 1) d.owner = pub; if (op === 3) d.owner = ''; d.authed = op !== 3; }
        d.renew();
      },
    },
  };
  d.renew();
  return d;
}

/** Another phone or browser: its own storage and memory, the same cloud. */
async function freshApp() {
  vi.resetModules();
  localStorage.clear();
  const auth = await import('../stores/authStore');
  auth.authUser.set(null); // the mock outlives resetModules
  const keys = await import('../ownerKey');
  const sec = await import('../deviceSecurity');
  return { ...keys, ...sec, signIn: (id: string | null, extra = {}) => auth.authUser.set(id ? { id, ...extra } as any : null) };
}

describe('the owner key', () => {
  beforeEach(() => {
    const m = new Map<string, string>();
    vi.stubGlobal('localStorage', { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => m.set(k, v), removeItem: (k: string) => m.delete(k), clear: () => m.clear() });
    vi.stubGlobal('window', { addEventListener() {} });
    vi.stubGlobal('document', { addEventListener() {}, visibilityState: 'visible' });
    cloud.rows.clear(); cloud.offline = false; cloud.reads = 0; cloud.delay = 0; cloud.auth.length = 0;
  });

  it('is made on the first sign-in, and is the same in every app after that', async () => {
    const a = await freshApp();
    a.signIn('u1');
    await vi.waitFor(() => expect(get(a.ownerKey)).not.toBeNull());
    const key = get(a.ownerKey)!;
    const b = await freshApp();
    b.signIn('u1');
    await vi.waitFor(() => expect(get(b.ownerKey)).toEqual(key));
  });

  it('two apps making one at the same moment settle on one', async () => {
    cloud.delay = 10;
    const a = await freshApp(), b = await freshApp();
    a.signIn('u1'); b.signIn('u1');
    const [ka, kb] = await Promise.all([a.confirmedOwnerKey(), b.confirmedOwnerKey()]);
    expect(ka).toEqual(kb);
  });

  it('works offline from the local copy, goes on sign-out, and never mixes accounts', async () => {
    const a = await freshApp();
    a.signIn('u1');
    const k1 = await a.confirmedOwnerKey();
    cloud.offline = true;
    a.signIn(null); // a session that couldn't be renewed is not a sign-out
    expect(await a.localOwnerKey()).toEqual(k1);
    cloud.auth.forEach((f) => f('SIGNED_OUT'));
    await vi.waitFor(() => expect(localStorage.getItem('ownerKey')).toBeNull());
    expect(await a.localOwnerKey()).toBeNull();
    cloud.offline = false;
    a.signIn('u2');
    expect((await a.confirmedOwnerKey()).pub).not.toBe(k1.pub);
  });

  it('is put back if the cloud lost it, not replaced', async () => {
    const a = await freshApp();
    a.signIn('u1');
    const k = await a.confirmedOwnerKey();
    cloud.rows.clear();
    expect(await a.confirmedOwnerKey()).toEqual(k);
    expect(cloud.rows.get('u1')?.private_key).toBe(k.priv);
  });

  it('secures a device; the account\'s other apps get in, nobody else does', async () => {
    const d = fakeDevice();
    const a = await freshApp();
    a.signIn('u1');
    await a.secure(d.link, ID);
    expect(d.owner).toBe(get(a.ownerKey)!.pub);

    d.authed = false; // another phone connects
    const b = await freshApp();
    await expect(b.unlock(d.link, ID, 'Lamp')).rejects.toThrow(/Sign in/);
    b.signIn('u2');
    await expect(b.unlock(d.link, ID, 'Lamp')).rejects.toBeInstanceOf(b.DeviceSecuredError);
    expect(d.authed).toBe(false);
    b.signIn('u1');
    await b.unlock(d.link, ID, 'Lamp');
    expect(d.authed).toBe(true);

    await b.release(d.link, ID);
    expect(d.owner).toBe('');
  });

  it('won\'t secure a device while the key can\'t be confirmed, or without an account', async () => {
    const d = fakeDevice();
    const a = await freshApp();
    await expect(a.secure(d.link, ID)).rejects.toThrow(/Sign in/);
    a.signIn('anon', { is_anonymous: true });
    await expect(a.secure(d.link, ID)).rejects.toThrow(/Sign in/);
    a.signIn('u1');
    await a.confirmedOwnerKey();
    cloud.offline = true;
    await expect(a.secure(d.link, ID)).rejects.toThrow(/offline/);
    expect(d.requests).toBe(0);
  });
});
