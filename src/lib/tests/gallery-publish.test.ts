// Publishing the same content again must not look like an update to everyone who imported it.
import { test, expect, vi } from 'vitest';
const db = vi.hoisted(() => ({ row: null as any, sent: null as any }));
vi.mock('$lib/supabase', () => {
  const q: any = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: db.row }), upsert: async (r: any) => { db.sent = r; return { error: null }; } };
  return { supabase: { from: () => q }, isSupabaseConfigured: () => true };
});
vi.mock('$lib/stores/authStore', async () => ({ authUser: (await import('svelte/store')).writable({ id: 'me' }) }));
const { publishPattern, contentHash } = await import('../gallery');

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
