import { writable, get } from 'svelte/store';
import { Preferences } from '@capacitor/preferences';
import { Capacitor } from '@capacitor/core';
import type { SerializedPattern } from '$lib/patternSerializer';
import { canonicalHash, contentHash, contentKey } from '$lib/patternHash';

// Current patterns store - now just array of SerializedPattern
export const patterns = writable<SerializedPattern[]>([]);

// Currently selected pattern store
export const currentPattern = writable<SerializedPattern | null>(null);

// Store for the current pattern name being edited
export const currentPatternName = writable<string>('');

const PATTERNS_KEY = 'patterns';
const CURRENT_PATTERN_KEY = 'currentPattern';

// Web fallback storage for development
const webStorage = {
  async get(options: { key: string }): Promise<{ value: string | null }> {
    const value = localStorage.getItem(options.key);
    return { value };
  },
  
  async set(options: { key: string; value: string }): Promise<void> {
    localStorage.setItem(options.key, options.value);
  }
};

// Detect if we're in a web environment and Capacitor isn't available
const useWebFallback = Capacitor.getPlatform() === 'web';

// Storage abstraction
const storage = useWebFallback ? webStorage : Preferences;

// --- Cloud-sync identity (Phase 0) ---------------------------------------------------------
// Every pattern carries a stable id + a last-writer-wins updatedAt (epoch ms). Deletions leave
// a tombstone so they propagate to other clients and don't resurrect on the next pull. None of
// this ever reaches the device (the BLE serializer builds meta from scratch as name+output).
const TOMBSTONES_KEY = 'patternTombstones';
export type Tombstone = { id: string; ms: number };

function nowMs(): number { return Date.now(); }
function newId(): string {
  try { return crypto.randomUUID(); }
  catch { return 'p_' + Math.random().toString(36).slice(2) + Date.now().toString(36); }
}
/**
 * Where a pattern lives in the stored list: by id first, then (for a pattern that has no id
 * yet) by name. Matching by name alone was the bug: two patterns may share a name (cloud sync
 * brings in one made elsewhere), and saving the selected one overwrote the OTHER entry with
 * the selected one's id — two entries with one id, which the Patterns page keys on, and Svelte
 * threw each_key_duplicate (Sentry CHROMABAY-APP-X).
 */
function indexOfPattern(list: SerializedPattern[], p: { meta?: { id?: string; name?: string } } | null | undefined, name?: string): number {
  const id = p?.meta?.id;
  if (id) {
    const i = list.findIndex((q) => q.meta?.id === id);
    if (i >= 0) return i;
  }
  const n = name ?? p?.meta?.name;
  return n ? list.findIndex((q) => q.meta?.name === n && !(id && q.meta?.id && q.meta.id !== id)) : -1;
}

/** Give every repeated id after the first a fresh one (repairs libraries the bug above left
 *  with duplicates). Returns true if it changed anything. */
function dedupeIds(list: SerializedPattern[]): boolean {
  const seen = new Set<string>();
  let changed = false;
  for (const p of list) {
    const id = p.meta?.id;
    if (id && seen.has(id)) { p.meta.id = newId(); p.meta.updatedAt = nowMs(); changed = true; }
    if (p.meta?.id) seen.add(p.meta.id);
  }
  return changed;
}

/** Ensure a pattern has an id + updatedAt. Returns true if it mutated. */
function ensureMeta(p: SerializedPattern): boolean {
  if (!p.meta) { (p as any).meta = { output: 1 }; }
  let changed = false;
  if (!p.meta.id) { p.meta.id = newId(); changed = true; }
  if (typeof p.meta.updatedAt !== 'number') { p.meta.updatedAt = nowMs(); changed = true; }
  return changed;
}

async function readStored(): Promise<SerializedPattern[]> {
  const { value } = await storage.get({ key: PATTERNS_KEY });
  return value ? JSON.parse(value) : [];
}
async function writeStored(list: SerializedPattern[]): Promise<void> {
  await storage.set({ key: PATTERNS_KEY, value: JSON.stringify(list) });
}

export async function getStoredPatterns(): Promise<SerializedPattern[]> { return readStored(); }
export async function getTombstones(): Promise<Tombstone[]> {
  const { value } = await storage.get({ key: TOMBSTONES_KEY });
  return value ? JSON.parse(value) : [];
}
async function saveTombstones(list: Tombstone[]): Promise<void> {
  await storage.set({ key: TOMBSTONES_KEY, value: JSON.stringify(list) });
}
/** Record a deletion so it syncs and won't be resurrected by a pull. */
async function addTombstone(id: string | undefined, ms: number): Promise<void> {
  if (!id) return;
  const tombs = await getTombstones();
  const existing = tombs.find(t => t.id === id);
  if (existing) existing.ms = Math.max(existing.ms, ms);
  else tombs.push({ id, ms });
  await saveTombstones(tombs);
}

/** Callback invoked (debounced by the sync layer) whenever the local library changes, so the
 *  cloud sync can push. Set by patternSync; no-op otherwise. Keeps the store dependency-free. */
export let onLibraryChanged: () => void = () => {};
export function setLibraryChangeHook(fn: () => void) { onLibraryChanged = fn; }

/** Set by flowStore. `flushEdits` saves an edit still waiting out the autosave delay: called
 *  before anything changes or replaces the current pattern, or that edit would be lost (or
 *  written over the next pattern). `reloadEditor` puts a pattern that replaced the current one
 *  from outside (cloud sync) into the editor, or the next autosave would undo it. */
let flushEdits: () => Promise<void> = async () => {};
let reloadEditor: (p: SerializedPattern) => void = () => {};
export function setEditorHooks(hooks: { flush: () => Promise<void>; reload: (p: SerializedPattern) => void }) {
  flushEdits = hooks.flush;
  reloadEditor = hooks.reload;
}

/** Called when renaming an import forked it (new id), so its old name can leave the devices. */
let onForkRenamed: (oldName: string) => void = () => {};
export function setForkRenameHook(fn: (oldName: string) => void) { onForkRenamed = fn; }

// Calculate seconds since 12:00AM April 19 2025
function getSecondsSinceApril19() {
  const april19 = new Date('2025-04-19T00:00:00.000Z');
  const now = new Date();
  return Math.floor((now.getTime() - april19.getTime()) / 1000);
}

// A new library's first pattern: a rainbow (left lane) with sparse white static (right lane)
// added over it by a Blend, shown from the left lane. Rainbow speed and angle, static fill and
// the blend mode are exposed as knobs, so the Interact page has something to turn from the
// start and the welcome tour has something to demonstrate on every tab.
const STARTER_OUTPUT = 0;
function starterNodes(): SerializedPattern['nodes'] {
  return [
    { t: 'rainbow', o: 0, x: { speed: 0, angle: 1 } },
    { t: 'static', o: 2, p: { speed: 43.2, fill: 0.06 }, x: { fill: 0 } },
    { t: 'blend', i: 0, i2: 2, o: STARTER_OUTPUT, p: { blend_mode: 1 /* Add */ }, x: { blend_mode: 0 } },
  ];
}

// Create default pattern
function createDefaultPattern(): SerializedPattern {
  const seconds = getSecondsSinceApril19();
  const name = `My First Pattern ${seconds}`;
  return {
    nodes: starterNodes(),
    meta: { output: STARTER_OUTPUT, name, id: newId(), updatedAt: nowMs() }
  };
}

export const TOUR_DEMO_NAME = 'Tour Demo';

/** The starter pattern under a fixed name, added to the library if it isn't there yet. The
 *  tour switches to it when the current pattern has no knobs to try on the Interact page. */
export async function ensureTourDemoPattern(): Promise<SerializedPattern> {
  const existing = get(patterns).find((p) => p.meta?.name === TOUR_DEMO_NAME);
  if (existing) return existing;
  const demo: SerializedPattern = {
    nodes: starterNodes(),
    meta: { output: STARTER_OUTPUT, name: TOUR_DEMO_NAME, id: newId(), updatedAt: nowMs() },
  };
  await savePattern(demo);
  return demo;
}

// Create new pattern with rainbow node (same as default)
export function createEmptyPattern(name?: string): SerializedPattern {
  if (!name) {
    const seconds = getSecondsSinceApril19();
    name = `My Pattern ${seconds}`;
  }
  return {
    nodes: [{ t: "rainbow", o: 1 }],
    meta: { output: 1, name, id: newId(), updatedAt: nowMs() }
  };
}

// Load patterns from preferences/localStorage
export async function loadPatterns() {
  try {
    await flushEdits();
    const { value } = await storage.get({ key: PATTERNS_KEY });
    
    if (value) {
      const patternsData: SerializedPattern[] = JSON.parse(value);
      // Backfill sync identity on any pre-existing patterns, and persist if we minted anything.
      let migrated = false;
      for (const p of patternsData) if (ensureMeta(p)) migrated = true;
      if (dedupeIds(patternsData)) migrated = true;
      if (migrated) await writeStored(patternsData);
      patterns.set(patternsData);
      
      // Load the saved current pattern name
      const savedCurrentPatternName = await loadCurrentPatternName();
      
      // Try to find and set the saved current pattern
      let patternToSet: SerializedPattern | null = null;
      
      if (savedCurrentPatternName && patternsData.length > 0) {
        // Look for the saved pattern
        patternToSet = patternsData.find(p => p.meta?.name === savedCurrentPatternName) || null;
        
        if (patternToSet) {
          currentPattern.set(patternToSet);
          currentPatternName.set(patternToSet.meta?.name || 'Unnamed Pattern');
          console.log('✅ Restored saved current pattern:', patternToSet.meta?.name);
        } else {
          console.log('⚠️ Saved current pattern no longer exists:', savedCurrentPatternName);
        }
      }
      
      // If no saved pattern was found or restored, default to first pattern
      if (!patternToSet && patternsData.length > 0) {
        patternToSet = patternsData[0];
        currentPattern.set(patternToSet);
        currentPatternName.set(patternToSet.meta?.name || 'Unnamed Pattern');
        // Save this as the new current pattern
        await saveCurrentPatternName(patternToSet.meta?.name || 'Unnamed Pattern');
        console.log('🎯 Set first pattern as current:', patternToSet.meta?.name);
      }
      
      console.log('✅ Loaded patterns:', patternsData.length, 'patterns from', useWebFallback ? 'localStorage' : 'Capacitor Preferences');
    } else {
      // No patterns exist, create the default one
      const defaultPattern = createDefaultPattern();
      await savePattern(defaultPattern);
      patterns.set([defaultPattern]);
      currentPattern.set(defaultPattern);
      currentPatternName.set(defaultPattern.meta?.name || 'Unnamed Pattern');
      // Save this as the current pattern
      await saveCurrentPatternName(defaultPattern.meta?.name || 'Unnamed Pattern');
      console.log('✅ Created default pattern:', defaultPattern.meta?.name);
    }
  } catch (error) {
    console.error('❌ Error loading patterns:', error);
    // Fallback to default pattern on error
    const defaultPattern = createDefaultPattern();
    patterns.set([defaultPattern]);
    currentPattern.set(defaultPattern);
    currentPatternName.set(defaultPattern.meta?.name || 'Unnamed Pattern');
    // Save this as the current pattern
    await saveCurrentPatternName(defaultPattern.meta?.name || 'Unnamed Pattern');
    console.log('🔄 Fallback to default pattern due to error');
  }
}

// Save a single pattern to the stored patterns
export async function savePattern(pattern: SerializedPattern) {
  try {
    // Look it up by the id it ARRIVED with: ensureMeta mints one for an id-less pattern
    // (save-as), which should still replace a stored pattern of the same name, as before.
    const arrivedWithId = !!pattern.meta?.id;
    ensureMeta(pattern);
    pattern.meta.updatedAt = nowMs(); // a save is a change → bump the LWW clock
    // Get current patterns
    const existingPatterns = await readStored();

    // Update or add the pattern: by id, else by name (see indexOfPattern).
    const patternName = pattern.meta?.name || 'Unnamed Pattern';
    const existingIndex = indexOfPattern(existingPatterns, arrivedWithId ? pattern : null, patternName);
    if (existingIndex >= 0) {
      // Overwritten by name: the replaced pattern is gone, or cloud sync would bring it back.
      const replaced = existingPatterns[existingIndex].meta?.id;
      if (replaced !== pattern.meta.id) await addTombstone(replaced, nowMs());
      existingPatterns[existingIndex] = pattern;
    } else {
      existingPatterns.push(pattern);
    }

    await writeStored(existingPatterns);
    patterns.set(existingPatterns);
    console.log('💾 Saved pattern:', patternName, 'to', useWebFallback ? 'localStorage' : 'Capacitor Preferences');
    onLibraryChanged();
  } catch (error) {
    console.error('❌ Error saving pattern:', error);
    throw error;
  }
}

// Simple function to get current pattern without type issues
function getCurrentPattern(): SerializedPattern | null {
  try {
    return get(currentPattern);
  } catch {
    return null;
  }
}

// Save the current pattern name to storage
async function saveCurrentPatternName(patternName: string) {
  try {
    await storage.set({ key: CURRENT_PATTERN_KEY, value: patternName });
  } catch (error) {
    console.error('❌ Error saving current pattern name:', error);
  }
}

// Load the current pattern name from storage
async function loadCurrentPatternName(): Promise<string | null> {
  try {
    const { value } = await storage.get({ key: CURRENT_PATTERN_KEY });
    return value;
  } catch (error) {
    console.error('❌ Error loading current pattern name:', error);
    return null;
  }
}

// Save current pattern with new serialized data
export async function saveCurrentPattern(serializedPattern: SerializedPattern, name?: string) {
  try {
    const current = getCurrentPattern();
    
    if (current) {
      const updatedPattern: SerializedPattern = {
        nodes: serializedPattern.nodes,
        meta: {
          output: serializedPattern.meta?.output ?? 1,
          name: name || current.meta?.name || 'Unnamed Pattern',
          id: current.meta?.id, // preserve identity across edits (savePattern mints if absent)
          updatedAt: current.meta?.updatedAt,
          // Preserve authorship AND sourceHash across edits: tweaking an imported pattern's
          // params does NOT make you the author (only Rename / Copy does), and it must NOT
          // un-pin the online version you checked out. sourceHash is the pinned remote hash
          // (git/lockfile-style) — the Online list re-offers a pattern only when the AUTHOR
          // re-publishes (remote hash != this pin), never because you edited your own copy.
          // Dropping it here made imported patterns reappear in Online after just selecting them.
          author: current.meta?.author,
          sourceHash: current.meta?.sourceHash,
          baseHash: current.meta?.baseHash,
        }
      };

      await savePattern(updatedPattern);
      currentPattern.set(updatedPattern);
      if (name) {
        currentPatternName.set(name);
        // Save the current pattern name to persist selection
        await saveCurrentPatternName(name);
      }
      
      // Mark pattern as clean after saving
      const { markPatternClean } = await import('$lib/flowStore');
      markPatternClean();
    }
  } catch (error) {
    console.error('❌ Error saving current pattern:', error);
    throw error;
  }
}

// Save As - create new pattern
export async function saveAsPattern(serializedPattern: SerializedPattern, name: string) {
  try {
    await flushEdits();
    const newPattern: SerializedPattern = {
      nodes: serializedPattern.nodes,
      meta: {
        output: serializedPattern.meta?.output ?? 1,
        name
      }
    };
    
    await savePattern(newPattern);
    currentPattern.set(newPattern);
    currentPatternName.set(name);
    // Save the current pattern name to persist selection
    await saveCurrentPatternName(name);
  } catch (error) {
    console.error('❌ Error saving pattern as:', error);
    throw error;
  }
}

// Rename current pattern. Another pattern that already has the new name is replaced.
export async function renameCurrentPattern(newName: string) {
  try {
    await flushEdits();
    const current = getCurrentPattern();
    
    if (!current) return;
    
    const oldName = current.meta?.name || 'Unnamed Pattern';
    
    // Get current patterns
    const { value } = await storage.get({ key: PATTERNS_KEY });
    const existingPatterns: SerializedPattern[] = value ? JSON.parse(value) : [];
    
    // Find and update the pattern: by id, else by its old name (see indexOfPattern).
    const existingIndex = indexOfPattern(existingPatterns, current, oldName);
    if (existingIndex >= 0) {
      const updatedPattern: SerializedPattern = {
        nodes: current.nodes,
        meta: {
          output: current.meta?.output ?? 1,
          name: newName,
          // Rename = make it your own. If it was imported (has a foreign author), fork it: a
          // NEW id + drop the author, so it's a distinct pattern you own (no id/author clash
          // with the original). Renaming your OWN pattern keeps its id (same pattern, new name).
          id: current.meta?.author ? newId() : (current.meta?.id ?? newId()),
          updatedAt: nowMs()
          // author intentionally omitted → this is now yours.
        }
      };

      const forked = !!current.meta?.id && current.meta.id !== updatedPattern.meta.id;
      existingPatterns[existingIndex] = updatedPattern;
      const kept = existingPatterns.filter((p) => p === updatedPattern || p.meta?.name !== newName);
      // Whatever is gone (the import this was forked from, a pattern it replaced) must stay gone.
      if (forked) await addTombstone(current.meta.id, nowMs());
      for (const p of existingPatterns) if (!kept.includes(p)) await addTombstone(p.meta?.id, nowMs());
      await writeStored(kept);

      // Update stores
      patterns.set(kept);
      if (forked && oldName !== newName) onForkRenamed(oldName);
      currentPattern.set(updatedPattern);
      currentPatternName.set(newName);
      // Save the current pattern name to persist selection
      await saveCurrentPatternName(newName);
      console.log('✏️ Renamed pattern from:', oldName, 'to:', newName);
      onLibraryChanged();
    }
  } catch (error) {
    console.error('❌ Error renaming pattern:', error);
    throw error;
  }
}

// Delete current pattern
export async function deleteCurrentPattern() {
  try {
    await flushEdits();
    const current = getCurrentPattern();
    
    if (!current) return;
    
    // Get current patterns
    const { value } = await storage.get({ key: PATTERNS_KEY });
    const existingPatterns: SerializedPattern[] = value ? JSON.parse(value) : [];
    
    // Remove the current pattern (match by name), tombstoning its id for sync.
    const currentName = current.meta?.name || 'Unnamed Pattern';
    for (const p of existingPatterns.filter(p => p.meta?.name === currentName)) await addTombstone(p.meta?.id, nowMs());
    const filteredPatterns = existingPatterns.filter(p => p.meta?.name !== currentName);

    // If no patterns left, create an empty one
    if (filteredPatterns.length === 0) {
      const emptyPattern = createEmptyPattern();
      filteredPatterns.push(emptyPattern);
    }

    await writeStored(filteredPatterns);

    // Update stores
    patterns.set(filteredPatterns);
    currentPattern.set(filteredPatterns[0]);
    currentPatternName.set(filteredPatterns[0].meta?.name || 'Unnamed Pattern');
    // Save the current pattern name to persist selection
    await saveCurrentPatternName(filteredPatterns[0].meta?.name || 'Unnamed Pattern');
    console.log('🗑️ Deleted pattern:', currentName);
    onLibraryChanged();
  } catch (error) {
    console.error('❌ Error deleting pattern:', error);
    throw error;
  }
}

// Switch to a different pattern: by id when given (names can repeat), else by name
export async function switchToPattern(patternName: string, id?: string) {
  try {
    await flushEdits();
    const allPatterns = get(patterns);
    
    const pattern = (id && allPatterns.find(p => p.meta?.id === id)) || allPatterns.find(p => p.meta?.name === patternName);
    if (pattern) {
      currentPattern.set(pattern);
      currentPatternName.set(pattern.meta?.name || 'Unnamed Pattern');
      // Save the current pattern name to persist selection
      await saveCurrentPatternName(pattern.meta?.name || 'Unnamed Pattern');
      console.log('🔄 Switched to pattern:', pattern.meta?.name);
    }
  } catch (error) {
    console.error('❌ Error switching pattern:', error);
    throw error;
  }
}

/** A free default name for a new pattern: "Pattern 4821" (random, not already taken). */
export function suggestPatternName(): string {
  for (let tries = 0; tries < 50; tries++) {
    const name = `Pattern ${1000 + Math.floor(Math.random() * 9000)}`;
    if (!patternNameExists(name)) return name;
  }
  return `Pattern ${Date.now() % 100000}`;
}

// Check if pattern name exists (for Save As validation)
export function patternNameExists(name: string): boolean {
  try {
    const allPatterns = get(patterns);
    return allPatterns.some(p => p.meta?.name === name);
  } catch {
    return false;
  }
}

// Delete a pattern by name (for patterns list page)
export async function deletePatternByName(patternName: string) {
  try {
    await flushEdits();
    // Get current patterns
    const { value } = await storage.get({ key: PATTERNS_KEY });
    const existingPatterns: SerializedPattern[] = value ? JSON.parse(value) : [];
    
    // Remove the pattern by name, tombstoning its id for sync.
    for (const p of existingPatterns.filter(p => p.meta?.name === patternName)) await addTombstone(p.meta?.id, nowMs());
    const filteredPatterns = existingPatterns.filter(p => p.meta?.name !== patternName);

    // If no patterns left, create an empty one
    if (filteredPatterns.length === 0) {
      const emptyPattern = createEmptyPattern();
      filteredPatterns.push(emptyPattern);
    }

    await writeStored(filteredPatterns);

    // Update stores
    patterns.set(filteredPatterns);

    // If the deleted pattern was the current one, switch to the first pattern
    const current = getCurrentPattern();
    if (current && current.meta?.name === patternName) {
      currentPattern.set(filteredPatterns[0]);
      currentPatternName.set(filteredPatterns[0].meta?.name || 'Unnamed Pattern');
      // Save the current pattern name to persist selection
      await saveCurrentPatternName(filteredPatterns[0].meta?.name || 'Unnamed Pattern');
    }

    console.log('🗑️ Deleted pattern:', patternName);
    onLibraryChanged();
  } catch (error) {
    console.error('❌ Error deleting pattern by name:', error);
    throw error;
  }
}

/**
 * Import a pattern into the local library (from the gallery). Keeps its `author`/`sourceHash`
 * attribution so an unchanged import stays "by <author>" (editing rebuilds meta without author
 * → it becomes yours). Auto-suffixes the name on a collision and reports it (dupe warning).
 */
/**
 * Fork a pattern into your library as YOUR OWN copy: same nodes/name (auto-suffixed on
 * collision) but a fresh id and NO author/sourceHash — so it's a distinct pattern you own
 * and can publish. This is the "Copy" action on an imported/foreign pattern (rename/copy per
 * the identity model). Does not change the current selection.
 */
export async function forkToLibrary(incoming: SerializedPattern): Promise<{ name: string }> {
  const list = await readStored();
  let name = incoming.meta?.name || 'Copy';
  if (list.some((p) => p.meta?.name === name)) { let i = 2; while (list.some((p) => p.meta?.name === `${name} ${i}`)) i++; name = `${name} ${i}`; }
  const p: SerializedPattern = {
    nodes: incoming.nodes ?? [],
    meta: { output: incoming.meta?.output ?? 1, name, id: newId(), updatedAt: nowMs() }, // no author/sourceHash → yours
  };
  list.push(p);
  await writeStored(list);
  patterns.set(list);
  onLibraryChanged();
  return { name };
}

export async function importLibraryPattern(incoming: SerializedPattern): Promise<{ name: string; collided: boolean }> {
  const list = await readStored();
  let name = incoming.meta?.name || 'Imported';
  const collided = list.some((p) => p.meta?.name === name);
  if (collided) { let i = 2; while (list.some((p) => p.meta?.name === `${name} ${i}`)) i++; name = `${name} ${i}`; }
  const p: SerializedPattern = {
    nodes: incoming.nodes ?? [],
    meta: {
      output: incoming.meta?.output ?? 1,
      name,
      id: newId(),
      updatedAt: nowMs(),
      author: incoming.meta?.author,
      sourceHash: incoming.meta?.sourceHash,
      baseHash: incoming.meta?.baseHash,
    },
  };
  list.push(p);
  await writeStored(list);
  patterns.set(list);
  onLibraryChanged();
  return { name, collided };
}

/** Has an import been changed since it came from the gallery? When that can't be told (imported
 *  before `baseHash` was kept, and the hash doesn't match), says yes, so nothing is lost. */
async function importWasEdited(p: SerializedPattern): Promise<boolean> {
  if (p.meta?.baseHash) return (await canonicalHash(p)) !== p.meta.baseHash;
  return (await contentHash(p)) !== p.meta?.sourceHash;
}

/**
 * Update a gallery import to the author's newer published version, in place: same local id and
 * name, new nodes and pinned `sourceHash`. If you had edited it, your version is kept next to it
 * as "Name (my version)" (`keptAs`), still credited to its author. Matches by author + name among
 * patterns that carry a `sourceHash`. Returns null when there is none, so the caller can import
 * fresh.
 */
export async function updateImportedPattern(incoming: SerializedPattern): Promise<{ name: string; keptAs?: string } | null> {
  await flushEdits();
  const list = await readStored();
  const author = incoming.meta?.author;
  const name = incoming.meta?.name;
  const i = list.findIndex((p) => p.meta?.sourceHash && p.meta?.author === author && p.meta?.name === name);
  if (i < 0 || !name) return null;
  const old = list[i];
  let keptAs: string | undefined;
  if (contentKey(old) !== contentKey(incoming) && await importWasEdited(old)) {
    keptAs = `${name} (my version)`;
    for (let n = 2; list.some((p) => p.meta?.name === keptAs); n++) keptAs = `${name} (my version ${n})`;
    list.push({ nodes: old.nodes, meta: { output: old.meta.output, name: keptAs, id: newId(), updatedAt: nowMs(), author } });
  }
  list[i] = {
    nodes: incoming.nodes ?? [],
    meta: { ...old.meta, output: incoming.meta?.output ?? 1, sourceHash: incoming.meta?.sourceHash, baseHash: incoming.meta?.baseHash, updatedAt: nowMs() },
  };
  await writeStored(list);
  patterns.set(list);
  onLibraryChanged();
  return { name, keptAs };
}

/**
 * Merge remote library rows into the local store: last-writer-wins by `updated_ms`, honoring
 * tombstones (a `deleted` row removes the local copy and records a tombstone so it won't
 * resurrect). Called by the cloud-sync pull. Returns whether anything changed locally.
 */
export async function applyRemoteLibrary(
  remote: { id: string; name: string; blob: any; deleted: boolean; updated_ms: number }[]
): Promise<{ changed: boolean }> {
  await flushEdits(); // an edit made just now is the newest version: let it take part in the merge
  const local = await readStored();
  const tombs = await getTombstones();
  const tombById = new Map(tombs.map((t) => [t.id, t]));
  let changed = false;

  for (const r of remote) {
    if (!r.id) continue;
    const idx = local.findIndex((p) => p.meta?.id === r.id);
    const lp = idx >= 0 ? local[idx] : undefined;
    const localMs = lp?.meta?.updatedAt ?? tombById.get(r.id)?.ms ?? -1;
    if (r.updated_ms <= localMs) continue; // local is newer or equal → keep it

    if (r.deleted) {
      if (idx >= 0) local.splice(idx, 1);
      const t = tombById.get(r.id);
      if (t) t.ms = r.updated_ms;
      else { const nt = { id: r.id, ms: r.updated_ms }; tombs.push(nt); tombById.set(r.id, nt); }
      changed = true;
    } else if (r.blob) {
      const p: SerializedPattern = {
        nodes: r.blob.nodes || [],
        meta: {
          ...(r.blob.meta || {}),
          name: r.name || r.blob.meta?.name || 'Unnamed Pattern',
          output: r.blob.meta?.output ?? 1,
          id: r.id,
          updatedAt: r.updated_ms,
        },
      };
      if (idx >= 0) local[idx] = p; else local.push(p);
      const ti = tombs.findIndex((t) => t.id === r.id);
      if (ti >= 0) { tombs.splice(ti, 1); tombById.delete(r.id); }
      changed = true;
    }
  }

  if (!changed) return { changed: false };

  if (local.length === 0) local.push(createEmptyPattern());
  await writeStored(local);
  await saveTombstones(tombs);
  patterns.set(local);

  // Keep the current selection valid (by id, else name, else fall back to the first).
  const cur = getCurrentPattern();
  const still = cur ? (local.find((p) => cur.meta?.id && p.meta?.id === cur.meta.id) ?? local.find((p) => p.meta?.name === cur.meta?.name)) : undefined;
  const pick = still ?? local[0];
  currentPattern.set(pick);
  currentPatternName.set(pick.meta?.name || 'Unnamed Pattern');
  if (!still || pick.meta?.name !== cur?.meta?.name) await saveCurrentPatternName(pick.meta?.name || 'Unnamed Pattern');
  // The editor still holds what was current before; its next autosave would undo this.
  if (cur && (pick.meta?.id !== cur.meta?.id || contentKey(pick) !== contentKey(cur))) reloadEditor(pick);

  return { changed: true };
}