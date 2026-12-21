// "Add motion example patterns" copies motion patterns from the gallery; it never makes new ones.
import { test, expect, vi, beforeEach } from 'vitest';

const gallery = vi.hoisted(() => ({
  rows: [] as any[],
  imported: [] as any[],
  available: true,
}));
const store = vi.hoisted(() => ({ stored: [] as any[], forkToLibrary: vi.fn() }));

vi.mock('$lib/gallery', () => ({
  isGalleryAvailable: () => gallery.available,
  browseGallery: vi.fn(async ({ offset = 0, limit = 60 }) => ({
    rows: gallery.rows.slice(offset, offset + limit),
    more: gallery.rows.length > offset + limit,
  })),
  importGalleryPattern: vi.fn(async (g: any, opts: any) => {
    gallery.imported.push({ g, opts });
    return { name: g.name, collided: false };
  }),
}));
vi.mock('$lib/stores/patternsStore', () => ({
  getStoredPatterns: async () => store.stored,
  forkToLibrary: store.forkToLibrary,
}));

import { addGalleryMotionExamples } from '$lib/examplePatterns';

const row = (name: string, nodes: any[], extra: any = {}) => ({
  id: name, author: 'a1', name, blob: { nodes, meta: { name, output: 0 } },
  content_hash: `h-${name}`, upvote_count: 0, created_at: '', ...extra,
});

beforeEach(() => {
  gallery.rows = []; gallery.imported = []; gallery.available = true;
  store.stored = []; store.forkToLibrary.mockClear();
});

test('imports only the gallery’s motion patterns, without upvoting, and creates nothing', async () => {
  gallery.rows = [
    row('Sand', [{ t: 'sand', o: 0 }]),
    row('Plain', [{ t: 'plasma', o: 0 }]),
    row('Tilted', [{ t: 'rainbow', o: 0, m: { angle: { s: 18, lo: 0, hi: 360, pr: 0.3 } } }]),
  ];
  const r = await addGalleryMotionExamples();
  expect(r).toEqual({ ok: true, added: ['Sand', 'Tilted'], found: 2 });
  expect(gallery.imported.map((i) => i.g.id)).toEqual(['Sand', 'Tilted']);
  expect(gallery.imported.every((i) => i.opts?.upvote === false)).toBe(true);
  expect(store.forkToLibrary).not.toHaveBeenCalled();
});

test('skips gallery patterns already in the library', async () => {
  gallery.rows = [row('Sand', [{ t: 'sand', o: 0 }]), row('Fluid', [{ t: 'fluid', o: 0 }])];
  store.stored = [{ nodes: [], meta: { name: 'Sand', author: 'a1', sourceHash: 'h-Sand' } }];
  const r = await addGalleryMotionExamples();
  expect(r).toEqual({ ok: true, added: ['Fluid'], found: 2 });
});

test('adds nothing when the gallery is unavailable or unreachable', async () => {
  gallery.available = false;
  expect((await addGalleryMotionExamples()).ok).toBe(false);
  gallery.available = true;
  const { browseGallery } = await import('$lib/gallery');
  vi.mocked(browseGallery).mockRejectedValueOnce(new Error('offline'));
  const r = await addGalleryMotionExamples();
  expect(r.ok).toBe(false);
  expect(gallery.imported).toEqual([]);
  expect(store.forkToLibrary).not.toHaveBeenCalled();
});
