// A pattern's content hash, as the gallery stores it (patterns.content_hash). No runtime imports,
// so scripts/publish-motion-examples.mjs loads it straight from Node.
import type { SerializedPattern } from './patternSerializer';

/** Hash the pattern's *content* (nodes + output), independent of name/id/timestamps. */
export async function contentHash(p: SerializedPattern): Promise<string> {
  const norm = JSON.stringify({ nodes: p.nodes ?? [], output: p.meta?.output ?? 1 });
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(norm));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
