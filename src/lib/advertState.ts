// What a device says about itself in its advertisement, read during a scan before connecting
// (firmware feat >= 11; see advStatePayload in esp32/src/main.cpp). Manufacturer data under
// company id 0xFFFF:
//   [u8 format][...format-specific]
//   format 1: [u8 flags][u32 FNV-1a hash of the current pattern name, LE]
//     flags: bit0 cycling, bit1 the pattern is Live only (not in its library), bit2 nothing loaded
// The format byte comes first so a later layout is never misread as this one: an unknown format
// is ignored. The name itself doesn't fit, so the hash is matched against names the app knows.

export interface AdvertState {
  cycling: boolean;
  live: boolean;
  empty: boolean;
  patternHash: number;
}

export const ADVERT_COMPANY_ID = 0xffff;

/** FNV-1a, 32-bit, over the name's UTF-8 bytes (same as the firmware). */
export function patternNameHash(name: string): number {
  let h = 2166136261;
  for (const b of new TextEncoder().encode(name)) {
    h ^= b;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Parse a scan result's manufacturer data (keyed by company id, as the BLE plugin reports it;
 * the payload after the company id). Null when the device doesn't advertise a known format.
 */
export function parseAdvertState(manufacturerData: Record<string, DataView> | undefined | null): AdvertState | null {
  const dv = manufacturerData?.[String(ADVERT_COMPANY_ID)];
  if (!dv || dv.byteLength < 1) return null;
  const format = dv.getUint8(0);
  if (format !== 1 || dv.byteLength < 6) return null;
  const flags = dv.getUint8(1);
  return {
    cycling: !!(flags & 1),
    live: !!(flags & 2),
    empty: !!(flags & 4),
    patternHash: dv.getUint32(2, true),
  };
}

/** The pattern name an advertisement points at, among the names given; null if none matches. */
export function advertPatternName(state: AdvertState, knownNames: Iterable<string>): string | null {
  if (state.empty) return null;
  for (const n of knownNames) if (patternNameHash(n) === state.patternHash) return n;
  return null;
}

/** One line for a scan list: what the device is doing, as far as the app can tell. */
export function describeAdvert(state: AdvertState | null | undefined, knownNames: Iterable<string>): string {
  if (!state) return '';
  if (state.empty) return 'Nothing playing';
  const name = advertPatternName(state, knownNames);
  if (state.cycling) return name ? `Cycling · now ${name}` : 'Cycling';
  return name ? `Playing ${name}` : 'Playing a pattern not in My Patterns';
}
