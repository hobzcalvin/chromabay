/**
 * "Add motion example patterns" (the device's Motion settings). The examples are particular
 * gallery patterns: the ones whose content matches MOTION_EXAMPLES (motionExamples.ts), published
 * by scripts/publish-motion-examples.mjs. Each is added exactly like importing it from the
 * gallery (attributed to its author, refreshed in place by a later import), except that a bulk
 * add isn't counted as upvotes. Nothing is made up here: an example that isn't in the gallery,
 * or a gallery that can't be reached, adds nothing.
 */
import { galleryPatternsByHash, importGalleryPattern, isGalleryAvailable, type GalleryPattern } from './gallery';
import { MOTION_EXAMPLES } from './motionExamples';
import { contentHash } from './patternHash';
import { getStoredPatterns } from './stores/patternsStore';

export type AddExamplesResult =
  | { ok: true; added: string[]; found: number }
  | { ok: false; error: string };

/**
 * Copy the motion examples from the gallery into the library, in MOTION_EXAMPLES order, skipping
 * any already there (an earlier import, by content or by author + name). `found` is how many of
 * the examples the gallery has, so the caller can tell "not published" from "you have them all".
 */
export async function addGalleryMotionExamples(): Promise<AddExamplesResult> {
  if (!isGalleryAvailable()) return { ok: false, error: 'The pattern gallery isn’t available in this app.' };
  try {
    const hashes = await Promise.all(MOTION_EXAMPLES.map((p) => contentHash(p)));
    const rows = await galleryPatternsByHash(hashes);
    // One gallery entry per example: the first (most upvoted) with its content.
    const byHash = new Map<string, GalleryPattern>();
    for (const g of rows) if (g.content_hash && !byHash.has(g.content_hash)) byHash.set(g.content_hash, g);
    const picks = hashes.flatMap((h) => byHash.get(h) ?? []);

    const have = await getStoredPatterns();
    const haveHashes = new Set(have.flatMap((p) => (p.meta?.sourceHash ? [p.meta.sourceHash] : [])));
    const owned = new Set(have.map((p) => `${p.meta?.author ?? ''}\u0000${p.meta?.name ?? ''}`));
    const added: string[] = [];
    for (const g of picks) {
      if (haveHashes.has(g.content_hash!)) continue;
      if (owned.has(`${g.author ?? ''}\u0000${g.name}`)) continue;
      const { name } = await importGalleryPattern(g, { upvote: false });
      added.push(name);
    }
    return { ok: true, added, found: picks.length };
  } catch (e: any) {
    return { ok: false, error: `Couldn’t reach the gallery${e?.message ? `: ${e.message}` : '.'}` };
  }
}
