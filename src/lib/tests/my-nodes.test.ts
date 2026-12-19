import { describe, it, expect, beforeEach } from 'vitest';
import { get } from 'svelte/store';
import { compileScript } from '$lib/script/index';
import { rewriteScriptName, scriptName, nodeDisplayLabel, cleanNodeName } from '$lib/script/nodeParams';
import {
  myNodes, saveMyNode, deleteMyNode, applyRemoteMyNodes, myNodesToPush, getStoredMyNodes, getMyNodeTombstones,
} from '$lib/stores/myNodesStore';

const BODY = 'param speed = 0.3 in 0..2\n\npixel {\n  return hsv(x + t * speed, 1, 1)\n}\n';

describe('name "…" in ChromaScript', () => {
  it('names the node and still compiles', () => {
    const r = compileScript(`name "Lava lamp"\n${BODY}`);
    expect(r.ok).toBe(true);
    expect(r.name).toBe('Lava lamp');
    expect(compileScript(BODY).name).toBeUndefined();
  });

  it('is only special before a string: name stays a usable identifier', () => {
    const r = compileScript('var name = 0.5\npixel {\n  return hsv(name, 1, 1)\n}\n');
    expect(r.ok).toBe(true);
    expect(r.name).toBeUndefined();
  });

  it('allows one name', () => {
    const r = compileScript(`name "A"\nname "B"\n${BODY}`);
    expect(r.ok).toBe(false);
    expect(r.diagnostics.some((d) => /one name/.test(d.message))).toBe(true);
  });

  it('rewrites, adds and removes the name line', () => {
    const added = rewriteScriptName(BODY, 'Spiral');
    expect(added.startsWith('name "Spiral"\n')).toBe(true);
    expect(scriptName(added)).toBe('Spiral');
    const renamed = rewriteScriptName(added, 'Galaxy');
    expect(renamed).toBe(added.replace('"Spiral"', '"Galaxy"'));
    expect(rewriteScriptName(renamed, '')).toBe(BODY);
    expect(cleanNodeName('  Say "hi"\n')).toBe('Say hi');
    expect(scriptName(rewriteScriptName(BODY, 'a "quoted" name'))).toBe('a quoted name');
  });

  it('labels a Code node by its name, others by their type name', () => {
    expect(nodeDisplayLabel('script', 'Code', `name "Lava"\n${BODY}`)).toBe('Lava');
    expect(nodeDisplayLabel('script', 'Code', BODY)).toBe('Code');
    expect(nodeDisplayLabel('rainbow', 'Rainbow', undefined)).toBe('Rainbow');
  });
});

describe('My nodes store', () => {
  beforeEach(() => {
    localStorage.removeItem('myNodes');
    localStorage.removeItem('myNodeTombstones');
    myNodes.set([]);
  });

  it('saves only named code that compiles, and updates by name', async () => {
    expect((await saveMyNode(BODY)).ok).toBe(false);
    expect((await saveMyNode('name "Bad"\npixel { return }')).ok).toBe(false);
    const a = await saveMyNode(`name "Lava"\n${BODY}`);
    expect(a.ok && a.created).toBe(true);
    const b = await saveMyNode(`name "lava"\n${BODY.replace('0.3', '0.9')}`);
    expect(b.ok && !b.created).toBe(true);
    const list = await getStoredMyNodes();
    expect(list).toHaveLength(1);
    expect(list[0].src).toContain('0.9');
    expect(get(myNodes)[0].name).toBe('lava');
  });

  it('deletes with a tombstone, and syncs last-writer-wins', async () => {
    const a = await saveMyNode(`name "Lava"\n${BODY}`);
    if (!a.ok) throw new Error('save failed');
    const id = a.node.id;
    // Not in the cloud yet: it gets pushed.
    expect((await myNodesToPush([], 'u1')).map((r) => r.id)).toEqual([id]);
    // An older remote copy doesn't overwrite it; a newer one does.
    await applyRemoteMyNodes([{ id, name: 'Lava', src: 'old', deleted: false, updated_ms: a.node.updatedAt - 1 }]);
    expect((await getStoredMyNodes())[0].src).toContain('param speed');
    const newer = `name "Lava 2"\n${BODY}`;
    await applyRemoteMyNodes([{ id, name: 'x', src: newer, deleted: false, updated_ms: a.node.updatedAt + 10 }]);
    expect((await getStoredMyNodes())[0]).toMatchObject({ name: 'Lava 2', src: newer });
    // A local delete leaves a tombstone that pushes and blocks an older remote copy.
    await deleteMyNode(id);
    expect(await getStoredMyNodes()).toHaveLength(0);
    expect((await getMyNodeTombstones()).map((t) => t.id)).toEqual([id]);
    const push = await myNodesToPush([{ id, name: 'x', src: newer, deleted: false, updated_ms: a.node.updatedAt + 10 }], 'u1');
    expect(push).toMatchObject([{ id, deleted: true, src: null }]);
    await applyRemoteMyNodes([{ id, name: 'x', src: newer, deleted: false, updated_ms: a.node.updatedAt + 10 }]);
    expect(await getStoredMyNodes()).toHaveLength(0);
    // A remote delete removes a node saved elsewhere.
    const c = await saveMyNode(`name "Ripples"\n${BODY}`);
    if (!c.ok) throw new Error('save failed');
    await applyRemoteMyNodes([{ id: c.node.id, name: '', src: null, deleted: true, updated_ms: c.node.updatedAt + 1 }]);
    expect(await getStoredMyNodes()).toHaveLength(0);
  });
});
