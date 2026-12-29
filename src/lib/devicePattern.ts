// Comparing a pattern in the app with the copy a device holds. The two differ in ways that don't
// matter: key order, a Code node's source (kept as node-level `s`, or left out when too big), and
// retired node types, which are converted on the way to the device.
import type { SerializedPattern } from './patternSerializer';
import { contentKey } from './patternHash';
import { migrateLegacyPattern } from './legacyOperators';
import { restoreScriptSource, stripAppOnlyParams } from './script/nodeParams';

function memo(fn: (p: SerializedPattern) => string) {
  const known = new WeakMap<SerializedPattern, string>(); // stored patterns are replaced, not mutated
  return (p: SerializedPattern): string => {
    let k = known.get(p);
    if (k === undefined) known.set(p, (k = fn(p)));
    return k;
  };
}
const restored = (p: SerializedPattern): SerializedPattern => {
  const m = migrateLegacyPattern(p);
  return { ...m, nodes: (m.nodes ?? []).map((n) => restoreScriptSource(n as any)) };
};

/** Everything a device stores of a pattern, Code node source included. */
export const storedKey = memo((p) => contentKey(restored(p)));
/** Only what makes a difference on the LEDs. */
export const playedKey = memo((p) => contentKey(stripAppOnlyParams(restored(p))));
