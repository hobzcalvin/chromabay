// Two patterns loaded in the same millisecond (the patterns list renders many previews at once,
// and selecting a pattern loads it into the editor alongside them) must not share node ids:
// operator state and automation are keyed by node id, so a shared id blended one pattern into
// another — a gallery import showed and saved a different pattern's automation.
import { test, expect, vi, afterEach } from 'vitest';
import { serializePattern, deserializePattern, type SerializedPattern } from '../patternSerializer';
import { NODE_TYPES } from '../flowStore';

afterEach(() => { vi.useRealTimers(); });

test('node ids are unique across deserializes in the same millisecond', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  const def = NODE_TYPES.find((n) => n.type === 'rainbow')!;
  const param = def.params.find((p) => p.type === 'float' || p.type === 'integer')!.name;
  const automated = {
    nodes: [{ t: 'rainbow', o: 1, m: { [param]: { s: 1, lo: 0, hi: 1, pr: 2 } } }],
    meta: { output: 1 },
  } as unknown as SerializedPattern;
  const plain = { nodes: [{ t: 'rainbow', o: 1 }], meta: { output: 1 } } as unknown as SerializedPattern;

  const a = deserializePattern(automated);
  const b = deserializePattern(plain);
  const idsA = new Set(a.nodes.map((n) => n.id));
  for (const n of b.nodes) expect(idsA.has(n.id)).toBe(false);

  // The plain pattern must not pick up the other one's automation.
  const saved = serializePattern(b.nodes, b.edges, b.nodeParameters, 'x');
  expect(saved.nodes[0].m).toBeUndefined();
});
