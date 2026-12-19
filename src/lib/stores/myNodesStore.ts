// "My nodes": named Code nodes the user saved to reuse, shown in Add Node next to the built-in
// nodes. A saved node is its source; its name is the code's own `name "…"` line, so a node keeps
// its name wherever its code goes (patterns, devices, the gallery). Saving a node under a name
// that's already there updates that entry.
//
// Local-first like the pattern library (patternsStore.ts): stored on the device, and synced to
// the signed-in user's other clients by patternSync.ts (table `library_nodes`), last-writer-wins
// by `updatedAt`, with tombstones so a deletion propagates and doesn't come back.
import { writable, get } from 'svelte/store';
import { Preferences } from '@capacitor/preferences';
import { Capacitor } from '@capacitor/core';
import { scriptName } from '$lib/script/nodeParams';
import { compileScript } from '$lib/script/index';

export interface MyNode { id: string; name: string; src: string; updatedAt: number }
export type MyNodeRemoteRow = { id: string; name: string; src: string | null; deleted: boolean; updated_ms: number };
type Tombstone = { id: string; ms: number };

const NODES_KEY = 'myNodes';
const TOMBSTONES_KEY = 'myNodeTombstones';

const storage = Capacitor.getPlatform() === 'web'
  ? {
      async get(o: { key: string }) { return { value: localStorage.getItem(o.key) }; },
      async set(o: { key: string; value: string }) { localStorage.setItem(o.key, o.value); },
    }
  : Preferences;

export const myNodes = writable<MyNode[]>([]);

const byName = (a: MyNode, b: MyNode) => a.name.localeCompare(b.name);
const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
function newId(): string {
  try { return crypto.randomUUID(); }
  catch {
    // Not a v4 UUID, but unique; Supabase's uuid column needs the hex form.
    const h = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
    return `${h()}${h()}-${h()}-4${h().slice(1)}-a${h().slice(1)}-${h()}${h()}${h()}`;
  }
}

async function readJson<T>(key: string): Promise<T[]> {
  try {
    const { value } = await storage.get({ key });
    const v = value ? JSON.parse(value) : [];
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
const writeJson = (key: string, v: unknown) => storage.set({ key, value: JSON.stringify(v) });

export async function getStoredMyNodes(): Promise<MyNode[]> { return readJson<MyNode>(NODES_KEY); }
export async function getMyNodeTombstones(): Promise<Tombstone[]> { return readJson<Tombstone>(TOMBSTONES_KEY); }

async function commit(list: MyNode[], tombs?: Tombstone[]): Promise<void> {
  list.sort(byName);
  await writeJson(NODES_KEY, list);
  if (tombs) await writeJson(TOMBSTONES_KEY, tombs);
  myNodes.set(list);
}

/** Set by the sync layer: called after a local change so it can push. */
let onChange: () => void = () => {};
export function setMyNodesChangeHook(fn: () => void) { onChange = fn; }

let loaded: Promise<void> | null = null;
export function loadMyNodes(): Promise<void> {
  loaded ??= getStoredMyNodes().then((l) => myNodes.set(l.sort(byName)));
  return loaded;
}

/** The saved node with this name, if any. */
export function findMyNode(name: string | undefined): MyNode | undefined {
  if (!name) return undefined;
  return get(myNodes).find((n) => sameName(n.name, name));
}

/**
 * Save a Code node's source to My nodes under the name its code gives (`name "…"`): a new entry,
 * or an update of the one with that name. Refuses code that doesn't compile or has no name.
 */
export async function saveMyNode(src: string): Promise<{ ok: true; node: MyNode; created: boolean } | { ok: false; reason: string }> {
  const r = compileScript(src);
  if (!r.ok) return { ok: false, reason: 'Fix the errors first' };
  const name = scriptName(src);
  if (!name) return { ok: false, reason: 'Give it a name first' };
  await loadMyNodes();
  const list = await getStoredMyNodes();
  const at = list.findIndex((n) => sameName(n.name, name));
  // Always newer than what it replaces, even if that came from a clock running ahead.
  const node: MyNode = { id: at >= 0 ? list[at].id : newId(), name, src, updatedAt: Math.max(Date.now(), at >= 0 ? list[at].updatedAt + 1 : 0) };
  if (at >= 0) list[at] = node; else list.push(node);
  await commit(list);
  onChange();
  return { ok: true, node, created: at < 0 };
}

export async function deleteMyNode(id: string): Promise<void> {
  const list = await getStoredMyNodes();
  const at = list.findIndex((n) => n.id === id);
  if (at < 0) return;
  const [gone] = list.splice(at, 1);
  const tombs = await getMyNodeTombstones();
  const ms = Math.max(Date.now(), gone.updatedAt + 1);
  const t = tombs.find((x) => x.id === id);
  if (t) t.ms = Math.max(t.ms, ms); else tombs.push({ id, ms });
  await commit(list, tombs);
  onChange();
}

/** Merge rows from the cloud: last-writer-wins by time, honoring deletions. */
export async function applyRemoteMyNodes(remote: MyNodeRemoteRow[]): Promise<{ changed: boolean }> {
  const list = await getStoredMyNodes();
  const tombs = await getMyNodeTombstones();
  let changed = false;
  for (const r of remote) {
    if (!r.id) continue;
    const at = list.findIndex((n) => n.id === r.id);
    const tomb = tombs.find((t) => t.id === r.id);
    const localMs = at >= 0 ? list[at].updatedAt : tomb?.ms ?? -1;
    if (r.updated_ms <= localMs) continue;
    if (r.deleted || !r.src) {
      if (at >= 0) list.splice(at, 1);
      if (tomb) tomb.ms = r.updated_ms; else tombs.push({ id: r.id, ms: r.updated_ms });
    } else {
      const node: MyNode = { id: r.id, name: scriptName(r.src) || r.name || 'Code', src: r.src, updatedAt: r.updated_ms };
      if (at >= 0) list[at] = node; else list.push(node);
      const ti = tombs.findIndex((t) => t.id === r.id);
      if (ti >= 0) tombs.splice(ti, 1);
    }
    changed = true;
  }
  if (changed) await commit(list, tombs);
  return { changed };
}

/** Rows to push: local entries and deletions newer than (or missing from) the cloud's. */
export async function myNodesToPush(remote: MyNodeRemoteRow[], uid: string) {
  const remoteById = new Map(remote.map((r) => [r.id, r]));
  const rows: (MyNodeRemoteRow & { user_id: string })[] = [];
  for (const n of await getStoredMyNodes()) {
    const rr = remoteById.get(n.id);
    if (!rr || n.updatedAt > rr.updated_ms) rows.push({ id: n.id, user_id: uid, name: n.name, src: n.src, deleted: false, updated_ms: n.updatedAt });
  }
  for (const t of await getMyNodeTombstones()) {
    const rr = remoteById.get(t.id);
    if (!rr || t.ms > rr.updated_ms) rows.push({ id: t.id, user_id: uid, name: '', src: null, deleted: true, updated_ms: t.ms });
  }
  return rows;
}
