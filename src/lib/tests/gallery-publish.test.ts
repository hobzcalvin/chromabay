// Publishing the same content again must not look like an update to everyone who imported it.
import { test, expect, vi } from 'vitest';
const db = vi.hoisted(() => ({ row: null as any, sent: null as any, mine: null as any }));
vi.mock('$lib/supabase', () => {
  const q: any = { then: (ok: any) => ok(db.mine), select: () => q, eq: () => q, maybeSingle: async () => ({ data: db.row }), upsert: async (r: any) => { db.sent = r; return { error: null }; } };
  return { supabase: { from: () => q }, isSupabaseConfigured: () => true };
});
vi.mock('$lib/stores/authStore', async () => ({ authUser: (await import('svelte/store')).writable({ id: 'me' }) }));
const { publishPattern, contentHash, myPublished } = await import('../gallery');
const { contentKey } = await import('../patternHash');

const p = (speed: number) => ({ nodes: [{ t: 'rainbow', o: 1, p: { speed, angle: 3 } }], meta: { name: 'Fire', output: 1 } }) as any;
test('same content keeps its hash; changed or new content gets its own', async () => {
  db.row = { content_hash: 'h1', blob: { meta: { output: 1 }, nodes: [{ o: 1, p: { angle: 3, speed: 5 }, t: 'rainbow' }] } };
  expect((await publishPattern(p(5))).ok).toBe(true);
  expect(db.sent.content_hash).toBe('h1');
  await publishPattern(p(6));
  expect(db.sent.content_hash).toBe(await contentHash(p(6)));
  db.row = null;
  await publishPattern(p(5));
  expect(db.sent.content_hash).toBe(await contentHash(p(5)));
});
test('what I published compares equal to my copy until I change it', async () => {
  db.mine = { data: [{ name: 'Fire', blob: { meta: { output: 1, name: 'Fire' }, nodes: [{ o: 1, p: { angle: 3, speed: 5 }, t: 'rainbow' }] } }], error: null };
  const mine = await myPublished();
  expect(mine!.get('Fire')).toBe(contentKey(p(5)));
  expect(mine!.get('Fire')).not.toBe(contentKey(p(6)));
  db.mine = { data: null, error: { message: 'offline' } };
  expect(await myPublished()).toBeNull(); // unknown, not "nothing published"
});
