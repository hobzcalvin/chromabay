// "Add motion example patterns" copies the published examples from the gallery: only those (by
// content), never other gallery patterns, and it never makes patterns of its own.
import { test, expect, vi, beforeEach } from 'vitest';
import { MOTION_EXAMPLES } from '$lib/motionExamples';

const gallery = vi.hoisted(() => ({ rows: [] as any[], imported: [] as any[], available: true, fail: false }));
const store = vi.hoisted(() => ({ stored: [] as any[], forkToLibrary: vi.fn() }));

vi.mock('$lib/gallery', () => {
  return {
    isGalleryAvailable: () => gallery.available,
    galleryPatternsByHash: vi.fn(async (hashes: string[]) => {
      if (gallery.fail) throw new Error('offline');
      return gallery.rows.filter((r) => hashes.includes(r.content_hash));
    }),
    importGalleryPattern: vi.fn(async (g: any, opts: any) => {
      gallery.imported.push({ g, opts });
      return { name: g.name, collided: false };
    }),
  };
});
vi.mock('$lib/stores/patternsStore', () => ({
  getStoredPatterns: async () => store.stored,
  forkToLibrary: store.forkToLibrary,
}));

import { addGalleryMotionExamples } from '$lib/examplePatterns';
import { contentHash } from '$lib/patternHash';

const hashOf = (p: any) => contentHash(p);
const row = async (p: any, extra: any = {}) => ({
  id: `id-${p.meta.name}`, author: 'pub', name: p.meta.name, blob: p,
  content_hash: await hashOf(p), upvote_count: 0, created_at: '', ...extra,
});

beforeEach(() => {
  gallery.rows = []; gallery.imported = []; gallery.available = true; gallery.fail = false;
  store.stored = []; store.forkToLibrary.mockClear();
});

test('imports the published examples, in order, without upvoting, and nothing else', async () => {
  const other = { nodes: [{ t: 'sand', o: 0, p: { amount: 0.9 } }], meta: { name: 'Someone’s Sand', output: 0 } };
  gallery.rows = [
    await row(MOTION_EXAMPLES[1]),
    await row(other),
    await row(MOTION_EXAMPLES[0]),
    await row(MOTION_EXAMPLES[0], { id: 'copy', author: 'someone' }), // same content, published again
  ];
  const r = await addGalleryMotionExamples();
  const names = [MOTION_EXAMPLES[0].meta.name, MOTION_EXAMPLES[1].meta.name];
  expect(r).toEqual({ ok: true, added: names, found: 2 });
  expect(gallery.imported.map((i) => i.g.id)).toEqual(names.map((n) => `id-${n}`));
  expect(gallery.imported.every((i) => i.opts?.upvote === false)).toBe(true);
  expect(store.forkToLibrary).not.toHaveBeenCalled();
});

test('skips examples already in the library', async () => {
  gallery.rows = await Promise.all(MOTION_EXAMPLES.slice(0, 2).map((p) => row(p)));
  store.stored = [{ nodes: [], meta: { name: MOTION_EXAMPLES[0].meta.name, author: 'pub', sourceHash: gallery.rows[0].content_hash } }];
  const r = await addGalleryMotionExamples();
  expect(r).toEqual({ ok: true, added: [MOTION_EXAMPLES[1].meta.name], found: 2 });
});

test('adds nothing when the examples aren’t published or the gallery can’t be reached', async () => {
  expect(await addGalleryMotionExamples()).toEqual({ ok: true, added: [], found: 0 });
  gallery.available = false;
  expect((await addGalleryMotionExamples()).ok).toBe(false);
  gallery.available = true; gallery.fail = true;
  expect((await addGalleryMotionExamples()).ok).toBe(false);
  expect(gallery.imported).toEqual([]);
  expect(store.forkToLibrary).not.toHaveBeenCalled();
});
