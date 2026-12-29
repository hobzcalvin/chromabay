// Online pattern gallery (documentation/PATTERN_LIFECYCLE.md). Author-scoped: patterns show as
// "Name · by author"; publishing upserts by (author, name). Importing copies into your
// library attributed to the original author, also after you edit it; renaming or copying it
// makes it yours. Adopting also registers an upvote. Public read; publish needs auth.
// Moderation (reports, blocked words, publishing terms): documentation/GALLERY_MODERATION.md.
import { get } from 'svelte/store';
import { supabase } from './supabase';
import { authUser } from './stores/authStore';
import { importLibraryPattern, updateImportedPattern } from './stores/patternsStore';
import type { SerializedPattern } from './patternSerializer';

export { contentHash } from './patternHash';
import { canonicalHash, contentHash, contentKey } from './patternHash';

export type GalleryPattern = {
  id: string;
  author: string | null;
  name: string;
  blob: SerializedPattern;
  content_hash: string | null;
  upvote_count: number;
  created_at: string;
  /** Reported and awaiting review: only its author and moderators get these rows. */
  hidden?: boolean;
  handle?: string; // author display name/handle, resolved from profiles
  /** Moderator review list only: open reports and the reasons given. */
  reports?: number;
  reasons?: string[];
};

// --- Publishing terms (documentation/GALLERY_MODERATION.md) --------------------------------
/**
 * Version of the publishing terms (PublishTermsDialog). Must match
 * public.current_publish_terms_version() in supabase/migrations: raise both together when the
 * terms change, and everyone is asked to accept again before their next publish.
 */
export const PUBLISH_TERMS_VERSION = 1;

/** Has the signed-in user accepted the current publishing terms? */
export async function hasAcceptedPublishTerms(): Promise<boolean> {
  const uid = get(authUser)?.id;
  if (!supabase || !uid) return false;
  const { data } = await supabase.from('profiles').select('publish_terms_version').eq('id', uid).single();
  return (data?.publish_terms_version ?? 0) >= PUBLISH_TERMS_VERSION;
}

/** Record that the signed-in user accepted the current publishing terms. */
export async function acceptPublishTerms(): Promise<{ ok: boolean; error?: string }> {
  const uid = get(authUser)?.id;
  if (!supabase || !uid) return { ok: false, error: 'Not signed in' };
  const { error } = await supabase.from('profiles').update({ publish_terms_version: PUBLISH_TERMS_VERSION }).eq('id', uid);
  return error ? { ok: false, error: error.message } : { ok: true };
}

/**
 * Publish the current pattern to the gallery (upsert by author+name). The database refuses a
 * pattern with a blocked word in its name or content (`error` says which word) and a publish by
 * someone who hasn't accepted the current terms (`needsTerms`).
 */
export async function publishPattern(p: SerializedPattern): Promise<{ ok: boolean; error?: string; needsTerms?: boolean }> {
  if (!supabase) return { ok: false, error: 'Cloud not configured' };
  const uid = get(authUser)?.id;
  if (!uid) return { ok: false, error: 'Sign in to publish' };
  const name = p.meta?.name || 'Untitled';
  // Publishing the same content again keeps its hash: the hash depends on key order, and a new one
  // would offer everyone who imported it an update that changes nothing.
  const { data: before } = await supabase.from('patterns').select('blob,content_hash').eq('author', uid).eq('name', name).maybeSingle();
  const same = before?.content_hash && before.blob && contentKey(before.blob) === contentKey(p);
  const { error } = await supabase
    .from('patterns')
    .upsert(
      { author: uid, name, blob: p, content_hash: same ? before.content_hash : await contentHash(p) },
      { onConflict: 'author,name' },
    );
  if (!error) return { ok: true };
  return { ok: false, error: error.message, needsTerms: error.hint === 'terms_not_accepted' };
}

/** Is the online gallery configured in this build? */
export const isGalleryAvailable = (): boolean => supabase !== null;

/** `review` (moderators only): the reported patterns waiting for a decision. */
export type GallerySort = 'top' | 'new' | 'review';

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
    .select('id,author,name,blob,content_hash,upvote_count,created_at,hidden,profiles(handle,display_name)');
  if (opts.sort === 'review') q = q.eq('hidden', true);
  q = opts.sort !== 'top'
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
  const counts = opts.sort === 'review' ? await openReportCounts() : new Map();
  const rows = page
    // A row without a usable blob can't be previewed or imported; skip it rather than crash.
    .filter((r: any) => r?.blob && Array.isArray(r.blob.nodes))
    .map((r: any) => ({
      ...r,
      handle: r.profiles?.handle || r.profiles?.display_name || 'anon',
      ...counts.get(r.id),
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

async function openReportCounts(): Promise<Map<string, { reports: number; reasons: string[] }>> {
  const { data, error } = await supabase!.rpc('open_report_counts');
  if (error) console.warn('[gallery] report counts failed:', error.message);
  return new Map((data || []).map((r: any) => [r.pattern_id, { reports: Number(r.reports), reasons: r.reasons ?? [] }]));
}

// --- Moderation ------------------------------------------------------------------------------

/**
 * Report a gallery pattern. It is hidden from everyone but its author and moderators until a
 * moderator reviews it, unless a moderator already approved this version. `hidden` says which.
 */
export async function reportPattern(id: string, reason?: string): Promise<{ ok: boolean; hidden?: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: 'Cloud not configured' };
  if (!get(authUser)) return { ok: false, error: 'Sign in to report a pattern' };
  const { data, error } = await supabase.rpc('report_pattern', { p_pattern: id, p_reason: reason?.trim() || null });
  return error ? { ok: false, error: error.message } : { ok: true, hidden: !!data };
}

/** Is the signed-in user a gallery moderator? */
export async function isModerator(): Promise<boolean> {
  const uid = get(authUser)?.id;
  if (!supabase || !uid) return false;
  const { data } = await supabase.from('moderators').select('user_id').eq('user_id', uid).maybeSingle();
  return !!data;
}

/** Moderator decision on a reported pattern: approve shows it again, remove deletes it. */
export async function moderatePattern(id: string, action: 'approve' | 'remove'): Promise<{ ok: boolean; error?: string }> {
  if (!supabase) return { ok: false, error: 'Cloud not configured' };
  const { error } = await supabase.rpc('moderate_pattern', { p_pattern: id, p_action: action });
  return error ? { ok: false, error: error.message } : { ok: true };
}

/**
 * The signed-in user's own gallery entries, however far down the gallery they sit: name → what is
 * published (contentKey), to compare with the copy in My Patterns. Null if they couldn't be read.
 */
export async function myPublished(): Promise<Map<string, string> | null> {
  const uid = get(authUser)?.id;
  if (!supabase || !uid) return new Map();
  const { data, error } = await supabase.from('patterns').select('name,blob').eq('author', uid);
  if (error) {
    console.warn('[gallery] my published patterns failed:', error.message);
    return null;
  }
  return new Map((data || []).map((r: any) => [r.name, contentKey(r.blob ?? {})]));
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
): Promise<{ name: string; collided: boolean; keptAs?: string }> {
  const incoming: SerializedPattern = {
    nodes: g.blob?.nodes ?? [],
    meta: {
      name: g.name,
      output: g.blob?.meta?.output ?? 1,
      author: g.author ?? undefined,
      sourceHash: g.content_hash ?? undefined,
    },
  };
  incoming.meta.baseHash = await canonicalHash(incoming);
  // A newer version of something you imported replaces that copy rather than landing next to it
  // as "Name 2". If you had edited it, your version is kept under another name (keptAs).
  const updated = await updateImportedPattern(incoming);
  const res = updated ? { ...updated, collided: false } : await importLibraryPattern(incoming);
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
