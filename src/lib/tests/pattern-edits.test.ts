// Edits aren't lost, undone or duplicated: switching, cloud sync, gallery updates, renames.
import { test, expect } from 'vitest';
import { get } from 'svelte/store';
import * as S from '../stores/patternsStore';
import { canonicalHash, contentHash } from '../patternHash';
import { selectPattern, setNodeParameter, flowNodes, nodeParameters } from '../flowStore';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const mk = (name: string, id: string, speed: number, extra: any = {}) =>
  ({ nodes: [{ t: 'rainbow', o: 1, p: { speed } }], meta: { name, id, output: 1, updatedAt: 1000, ...extra } }) as any;
const seed = (...l: any[]) => {
  localStorage.setItem('patterns', JSON.stringify(l)); localStorage.setItem('patternTombstones', '[]'); S.patterns.set(l);
};
const stored = () => S.getStoredPatterns();
const speedOf = async (id: string) => (await stored()).find((p) => p.meta?.id === id)?.nodes[0].p?.speed;
const names = async () => (await stored()).map((p) => p.meta?.name);
const tweak = (param: string, v: number) => setNodeParameter(get(flowNodes).find((n: any) => n.data.type === 'rainbow')!.id, param, v);
const inEditor = (param: string) => get(nodeParameters).get(get(flowNodes).find((n: any) => n.data.type === 'rainbow')!.id)?.get(param);

test('updating an edited import keeps my version next to it', async () => {
  const mine = mk('Fire', 'i', 5, { author: 'bob', sourceHash: 'h1' });
  mine.meta.baseHash = await canonicalHash(mine);
  seed(mine); S.currentPattern.set(mine);
  await S.saveCurrentPattern(mk('Fire', 'i', 77));
  const r = await S.updateImportedPattern(mk('Fire', 'z', 9, { author: 'bob', sourceHash: 'h2' }));
  expect(r).toEqual({ name: 'Fire', keptAs: 'Fire (my version)' });
  expect(await speedOf('i')).toBe(9);
  const kept = (await stored()).find((p) => p.meta.name === 'Fire (my version)')!;
  expect(kept.nodes[0].p?.speed).toBe(77);
  expect(kept.meta.author).toBe('bob');
});
test('updating an unedited import makes no copy', async () => {
  const a = mk('Fire', 'i', 5, { author: 'bob', sourceHash: 'h1' }); a.meta.baseHash = await canonicalHash(a);
  const b = mk('Ice', 'j', 5, { author: 'bob' }); b.meta.sourceHash = await contentHash(b); // imported before baseHash
  seed(a, b);
  for (const n of ['Fire', 'Ice']) expect(await S.updateImportedPattern(mk(n, 'z', 9, { author: 'bob' }))).toEqual({ name: n, keptAs: undefined });
  expect(await stored()).toHaveLength(2);
});
test('a tweak survives switching pattern, or reopening the same one, right after it', async () => {
  const A = mk('A', 'a', 5), B = mk('B', 'b', 6); seed(A, B);
  await selectPattern(A);
  tweak('speed', 88);
  await selectPattern(B); await sleep(700);
  expect([await speedOf('a'), await speedOf('b')]).toEqual([88, 6]);
  await selectPattern(A); // an old object: the stored version is what opens
  expect(inEditor('speed')).toBe(88);
  tweak('speed', 40);
  await S.loadPatterns(); // what opening the editor does first
  expect(get(S.currentPattern)?.nodes[0].p?.speed).toBe(40);
});
test('no save when nothing changed; changes after that are saved', async () => {
  const A = mk('A', 'a', 5); seed(A);
  await selectPattern(A);
  flowNodes.update((n) => [...n]); await sleep(700);
  expect((await stored())[0].meta.updatedAt).toBe(1000);
  for (const v of [7, 5]) { tweak('speed', v); await sleep(700); expect(await speedOf('a')).toBe(v); }
});
test('a change from another client is loaded into the editor, so the next tweak keeps it', async () => {
  const A = mk('A', 'a', 5); seed(A); await selectPattern(A);
  await S.applyRemoteLibrary([{ id: 'a', name: 'A', deleted: false, updated_ms: Date.now() + 10, blob: mk('A', 'a', 60) }]);
  await sleep(300);
  tweak('saturation', 42); await sleep(700);
  expect((await stored())[0].nodes[0].p).toMatchObject({ speed: 60, saturation: 42 });
});
test('deleted by another client: the open graph is not written over the next pattern', async () => {
  const A = mk('A', 'a', 5), B = mk('B', 'b', 6); seed(A, B); await selectPattern(A);
  await S.applyRemoteLibrary([{ id: 'a', name: '', deleted: true, updated_ms: Date.now() + 10, blob: null }]);
  await sleep(300);
  tweak('saturation', 42); await sleep(700);
  expect((await stored())[0].nodes[0].p).toMatchObject({ speed: 6, saturation: 42 });
});
test('a renamed import does not come back with the next cloud sync', async () => {
  const I = mk('Fire', 'i', 5, { author: 'bob', sourceHash: 'h1' }); seed(I); S.currentPattern.set(I);
  await S.renameCurrentPattern('Mine');
  await S.applyRemoteLibrary([{ id: 'i', name: 'Fire', deleted: false, updated_ms: 1000, blob: I }]);
  expect(await names()).toEqual(['Mine']);
});
test('renaming or saving onto a taken name replaces that pattern for good', async () => {
  const A = mk('A', 'a', 5), B = mk('B', 'b', 6), row = { id: 'b', name: 'B', deleted: false, updated_ms: 1000, blob: B };
  seed(A, B); S.currentPattern.set(A);
  await S.renameCurrentPattern('B');
  await S.applyRemoteLibrary([row]);
  expect((await stored()).map((p) => p.meta?.id)).toEqual(['a']);
  seed(A, B); S.currentPattern.set(A);
  await S.saveAsPattern(A, 'B');
  await S.applyRemoteLibrary([row]);
  expect(await names()).toEqual(['A', 'B']);
  expect((await stored()).some((p) => p.meta?.id === 'b')).toBe(false);
});
