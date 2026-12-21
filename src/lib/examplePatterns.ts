/**
 * Example patterns for the sensor features, offered from the device's Motion settings ("Add
 * motion example patterns"). They come from the online gallery: the button copies the gallery's
 * most upvoted patterns that react to motion into the library, the same as importing each one
 * from the gallery (attributed to its author, refreshed in place by a later import). Nothing is
 * made up here: if the gallery can't be reached, nothing is added.
 */
import { browseGallery, importGalleryPattern, isGalleryAvailable, type GalleryPattern } from './gallery';
import { patternUsesMotion } from './patternAudio';
import { getStoredPatterns } from './stores/patternsStore';

/** How many motion patterns one press adds at most. */
const MAX_EXAMPLES = 12;
/** How far down the gallery to look for them. */
const MAX_SCAN = 1000;
const PAGE = 200;

export type AddExamplesResult =
  | { ok: true; added: string[]; found: number }
  | { ok: false; error: string };

/**
 * Copy the gallery's top motion patterns into the library, skipping any already there (an
 * earlier import of the same gallery pattern, by content or by author + name). `found` is how
 * many motion patterns the gallery offered, so the caller can tell "none in the gallery" from
 * "you already have them all".
 */
export async function addGalleryMotionExamples(): Promise<AddExamplesResult> {
  if (!isGalleryAvailable()) return { ok: false, error: 'The pattern gallery isn’t available in this app.' };
  try {
    const picks: GalleryPattern[] = [];
    for (let offset = 0; offset < MAX_SCAN && picks.length < MAX_EXAMPLES; offset += PAGE) {
      const { rows, more } = await browseGallery({ sort: 'top', limit: PAGE, offset });
      for (const g of rows) if (patternUsesMotion(g.blob) && picks.length < MAX_EXAMPLES) picks.push(g);
      if (!more) break;
    }
    const have = await getStoredPatterns();
    const hashes = new Set(have.flatMap((p) => (p.meta?.sourceHash ? [p.meta.sourceHash] : [])));
    const owned = new Set(have.map((p) => `${p.meta?.author ?? ''}\u0000${p.meta?.name ?? ''}`));
    const added: string[] = [];
    for (const g of picks) {
      if (g.content_hash && hashes.has(g.content_hash)) continue;
      if (owned.has(`${g.author ?? ''}\u0000${g.name}`)) continue;
      const { name } = await importGalleryPattern(g, { upvote: false });
      added.push(name);
    }
    return { ok: true, added, found: picks.length };
  } catch (e: any) {
    return { ok: false, error: `Couldn’t reach the gallery${e?.message ? `: ${e.message}` : '.'}` };
  }
}
