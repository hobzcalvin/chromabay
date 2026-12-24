// Is one firmware older than another? The device's own rule for signed updates
// (esp32/src/fw_version_check.h): they only go up, unless someone is at the device. Kept the same
// here so the app can say so before sending 1.5 MB.

const TAG = '\x01CBFW='; // FW_VERSION_TAG in esp32/src/firmware_version.h

/** fwvA.B.C, or fwvA.B.C-<channel>; null for anything else (a developer's build). */
function parse(v: string | null | undefined): number[] | null {
  const m = /^fwv(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-|$)/.exec(v ?? '');
  return m && [Number(m[1]), Number(m[2]), Number(m[3])];
}

/** `candidate` null: an image that doesn't say (from before versions were tagged). */
export function isDowngrade(running: string | null | undefined, candidate: string | null | undefined): boolean {
  const a = parse(running), b = parse(candidate);
  if (!a) return false;
  if (!b) return true;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return b[i] < a[i];
  return false;
}

/** The version a firmware image says it is, or null. */
export function imageVersion(image: ArrayBuffer): string | null {
  const b = new Uint8Array(image);
  for (let i = b.indexOf(1); i >= 0; i = b.indexOf(1, i + 1)) {
    let k = 1;
    while (k < TAG.length && b[i + k] === TAG.charCodeAt(k)) k++;
    if (k < TAG.length) continue;
    const from = i + k, end = b.indexOf(0, from);
    if (end > from && end - from < 64) return new TextDecoder('latin1').decode(b.subarray(from, end));
  }
  return null;
}
