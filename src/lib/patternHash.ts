// A pattern's content hash, as the gallery stores it (patterns.content_hash). No runtime imports,
// so scripts/publish-motion-examples.mjs loads it straight from Node.
import type { SerializedPattern } from './patternSerializer';

/** JSON with every object's keys in order and empty fields left out: equal for equal content.
 *  (A trip through the database's jsonb, or a device, can reorder keys.) */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().filter((k) => o[k] !== undefined && o[k] !== null)
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** What a pattern IS (nodes + output), independent of name/id/timestamps and key order. */
export function contentKey(p: SerializedPattern): string {
  return canonicalJson({ nodes: p.nodes ?? [], output: p.meta?.output ?? 1 });
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Hash of contentKey: the same for the same content, whatever its key order. */
export const canonicalHash = (p: SerializedPattern): Promise<string> => sha256(contentKey(p));

/**
 * The gallery's content hash. It depends on key order, but published rows and every import's
 * `sourceHash` hold hashes made this way, so it can't change: to ask whether two patterns are the
 * same, compare contentKey / canonicalHash instead.
 */
export const contentHash = (p: SerializedPattern): Promise<string> =>
  sha256(JSON.stringify({ nodes: p.nodes ?? [], output: p.meta?.output ?? 1 }));
