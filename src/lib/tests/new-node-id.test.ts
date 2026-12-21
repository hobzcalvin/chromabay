// Adding nodes to a loaded pattern must give each new node an id of its own. The next id used to
// come from every node id's digits run together; a loaded node's id ("deserialized_rainbow_
// 1766300048000_0_123") made a number past 2^53, where +1 rounds back to the same number, so two
// nodes added in a row shared an id: the second took over the first's operator and parameters
// (it rendered as the Radial Rainbow added before it, under the title Moving Blobs).
import { test, expect } from 'vitest';
import { get } from 'svelte/store';
import { flowNodes, nextNodeId, allocateNodeId, nextFreeNodeNumber, createNodeFromType, getNodeDefinition } from '../flowStore';

const node = (id: string) => createNodeFromType(getNodeDefinition('rainbow')!, id, { x: 0, y: 0 });

test('loaded node ids do not count toward the next new id', () => {
  expect(nextFreeNodeNumber([node('deserialized_rainbow_1766300048000_0_123'), node('deserialized_output_1766300048000_124')])).toBe(1);
  expect(nextFreeNodeNumber([node('3'), node('deserialized_rainbow_1766300048000_0_123')])).toBe(4);
});

test('nodes added in a row to a loaded pattern get distinct ids', () => {
  flowNodes.set([node('deserialized_rainbow_1766300048000_0_123'), node('deserialized_output_1766300048000_124')]);
  nextNodeId.set(nextFreeNodeNumber(get(flowNodes)));
  const ids: string[] = [];
  for (const t of ['rainbow', 'movingblob', 'plasma']) {
    const id = allocateNodeId();
    flowNodes.update((ns) => [...ns, createNodeFromType(getNodeDefinition(t)!, id, { x: 0, y: 0 })]);
    ids.push(id);
  }
  expect(new Set(ids).size).toBe(3);
  expect(ids).toEqual(['1', '2', '3']);
});

test('a new id skips one already taken, whatever nextNodeId says', () => {
  flowNodes.set([node('1'), node('2')]);
  nextNodeId.set(2);
  expect(allocateNodeId()).toBe('3');
});
