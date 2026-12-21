// Online pattern gallery (documentation/PATTERN_LIFECYCLE.md). Author-scoped: patterns show as
// "Name · by author"; publishing upserts by (author, name). Importing copies into your
// library attributed to the original author — editing it (which rebuilds meta without
// `author`) makes it yours, so an *unchanged* import stays "by <author>" and isn't a
// second copy you own. Adopting also registers an upvote. Public read; publish needs auth.
import { get } from 'svelte/store';
import { supabase } from './supabase';
import { authUser } from './stores/authStore';
import { importLibraryPattern, updateImportedPattern } from './stores/patternsStore';
import type { SerializedPattern } from './patternSerializer';

export { contentHash } from './patternHash';
import { contentHash } from './patternHash';

export type GalleryPattern = {
  id: string;
  author: string | null;
  name: string;
  blob: SerializedPattern;
  content_hash: string | null;
  upvote_count: number;
  created_at: string;
  handle?: string; // author display name/handle, resolved from profiles
};

/** Publish the current pattern to the gallery (upsert by author+name). */
export async function publishPattern(p: SerializedPattern): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: 'Cloud not configured' };
  const uid = get(authUser)?.id;
  if (!uid) return { ok: false, error: 'Sign in to publish' };
  const { error } = await supabase
    .from('patterns')
    .upsert(
      { author: uid, name: p.meta?.name || 'Untitled', blob: p, content_hash: await contentHash(p) },
      { onConflict: 'author,name' },
    );
  return error ? { ok: false, error: error.message } : { ok: true };
}

/** Is the online gallery configured in this build? */
export const isGalleryAvailable = (): boolean => supabase !== null;

export type GallerySort = 'top' | 'new';

/**
 * Browse public gallery patterns (search by name), a page at a time: `limit` rows starting at
 * `offset`. `top` = most upvoted first, `new` = newest first. `more` says whether rows remain
 * past this page. Throws on a network/database error so the caller can say so instead of
 * silently showing nothing (a swallowed error used to look exactly like an empty gallery).
 */
export async function browseGallery(
  opts: { search?: string; limit?: number; offset?: number; sort?: GallerySort } = {},
): Promise<{ rows: GalleryPattern[]; more: boolean }> {
  if (!supabase) return { rows: [], more: false };
  let q = supabase
    .from('patterns')
    .select('id,author,name,blob,content_hash,upvote_count,created_at,profiles(handle,display_name)');
  q = opts.sort === 'new'
    ? q.order('created_at', { ascending: false })
    : q.order('upvote_count', { ascending: false }).order('created_at', { ascending: false });
  // Ask for one row past the page: if it comes back, there's more to show.
  const limit = opts.limit ?? 60, offset = opts.offset ?? 0;
  q = q.range(offset, offset + limit);
  // PostgREST `ilike` treats % and _ as wildcards; escape them so a search is literal.
  const term = opts.search?.trim().replace(/[\\%_]/g, (c) => `\\${c}`);
  if (term) q = q.ilike('name', `%${term}%`);
  const { data, error } = await q;
  if (error) {
    console.warn('[gallery] browse failed:', error.message);
    throw new Error(error.message);
  }
  const page = (data || []).slice(0, limit);
  const rows = page
    // A row without a usable blob can't be previewed or imported; skip it rather than crash.
    .filter((r: any) => r?.blob && Array.isArray(r.blob.nodes))
    .map((r: any) => ({
      ...r,
      handle: r.profiles?.handle || r.profiles?.display_name || 'anon',
    }));
  return { rows, more: (data?.length ?? 0) > limit };
}

/**
 * Gallery entries whose content hash is one of `hashes`, most upvoted (then oldest) first.
 * Throws on a network/database error, like browseGallery.
 */
export async function galleryPatternsByHash(hashes: string[]): Promise<GalleryPattern[]> {
  if (!supabase || hashes.length === 0) return [];
  const { data, error } = await supabase
    .from('patterns')
    .select('id,author,name,blob,content_hash,upvote_count,created_at,profiles(handle,display_name)')
    .in('content_hash', hashes)
    .order('upvote_count', { ascending: false })
    .order('created_at', { ascending: true });
  if (error) throw new Error(error.message);
  return (data || [])
    .filter((r: any) => r?.blob && Array.isArray(r.blob.nodes))
    .map((r: any) => ({ ...r, handle: r.profiles?.handle || r.profiles?.display_name || 'anon' }));
}

/** Names of the signed-in user's own gallery entries, however far down the gallery they sit. */
export async function myPublishedNames(): Promise<Set<string>> {
  const uid = get(authUser)?.id;
  if (!supabase || !uid) return new Set();
  const { data, error } = await supabase.from('patterns').select('name').eq('author', uid);
  if (error) {
    console.warn('[gallery] my published names failed:', error.message);
    return new Set();
  }
  return new Set((data || []).map((r: any) => r.name));
}

/** Remove one of YOUR published patterns from the gallery (RLS: author only). */
export async function unpublishPattern(id: string): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: 'Cloud not configured' };
  const uid = get(authUser)?.id;
  if (!uid) return { ok: false, error: 'Sign in to unpublish' };
  const { error } = await supabase.from('patterns').delete().eq('id', id).eq('author', uid);
  return error ? { ok: false, error: error.message } : { ok: true };
}

/**
 * When someone opens a share LINK for a pattern that's also published in the gallery, count it as
 * an upvote (adoption = upvote, same as importing from the gallery). Matches by content hash, so it
 * works for any copy of the same pattern; no-op if the pattern isn't published or the user is signed
 * out. Fire-and-forget.
 */
export async function upvoteSharedIfPublished(p: SerializedPattern): Promise<void> {
  if (!supabase) return;
  const uid = get(authUser)?.id;
  if (!uid) return;
  try {
    const hash = p.meta?.sourceHash || (await contentHash(p));
    const { data } = await supabase.from('patterns').select('id').eq('content_hash', hash).limit(1);
    const id = data?.[0]?.id;
    if (id) await supabase.from('upvotes').upsert({ user_id: uid, pattern_id: id });
  } catch (e: any) {
    console.warn('[gallery] shared-link upvote failed:', e?.message);
  }
}

/**
 * Copy a gallery pattern into the local library (attributed to its author) + upvote it. Pass
 * `upvote: false` for copies the user didn't pick one by one (the example-pattern buttons), so a
 * bulk add doesn't count as adopting each.
 */
export async function importGalleryPattern(
  g: GalleryPattern,
  opts: { upvote?: boolean } = {},
): Promise<{ name: string; collided: boolean }> {
  const incoming: SerializedPattern = {
    nodes: g.blob?.nodes ?? [],
    meta: {
      name: g.name,
      output: g.blob?.meta?.output ?? 1,
      author: g.author ?? undefined,
      sourceHash: g.content_hash ?? undefined,
    },
  };
  // A newer version of something you imported (and haven't edited) replaces that copy rather
  // than landing next to it as "Name 2".
  const updated = await updateImportedPattern(incoming);
  const res = updated ? { name: updated.name, collided: false } : await importLibraryPattern(incoming);
  // Adopting a pattern is an upvote (idempotent per user).
  const uid = get(authUser)?.id;
  if (supabase && uid && opts.upvote !== false) {
    await supabase.from('upvotes').upsert({ user_id: uid, pattern_id: g.id }).then(
      () => {},
      (e: any) => console.warn('[gallery] upvote failed:', e?.message),
    );
  }
  return res;
}
