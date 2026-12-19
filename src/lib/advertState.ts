// What a device says about itself in its advertisement, read during a scan before connecting
// (firmware feat >= 11; see advStatePayload in esp32/src/main.cpp). Manufacturer data under
// company id 0xFFFF:
//   [u8 format][...format-specific]
//   format 2: [u8 flags][u8 global brightness 0-255][u24 low 3 bytes of the name hash, LE]
//   format 1 (older firmware): [u8 flags][u32 FNV-1a hash of the current pattern name, LE]
//     flags: bit0 cycling, bit1 the pattern is Live only (not in its library), bit2 nothing loaded
// The format byte comes first so a later layout is never misread as this one: an unknown format
// is ignored. The name itself doesn't fit, so the hash is matched against names the app knows.

export interface AdvertState {
  cycling: boolean;
  live: boolean;
  empty: boolean;
  /** Low 24 bits (format 2) or all 32 (format 1) of the name hash; compare with hashMatches. */
  patternHash: number;
  hashBits: 24 | 32;
  /** Global brightness 0-255; null when the firmware doesn't advertise it (format 1). */
  brightness: number | null;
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
  if (format === 1 && dv.byteLength >= 6) {
    const flags = dv.getUint8(1);
    return { ...flagsOf(flags), patternHash: dv.getUint32(2, true), hashBits: 32, brightness: null };
  }
  if (format === 2 && dv.byteLength >= 6) {
    const flags = dv.getUint8(1);
    const h = dv.getUint8(3) | (dv.getUint8(4) << 8) | (dv.getUint8(5) << 16);
    return { ...flagsOf(flags), patternHash: h >>> 0, hashBits: 24, brightness: dv.getUint8(2) };
  }
  return null;
}

function flagsOf(flags: number) {
  return { cycling: !!(flags & 1), live: !!(flags & 2), empty: !!(flags & 4) };
}

function hashMatches(state: AdvertState, name: string): boolean {
  const h = patternNameHash(name);
  return (state.hashBits === 24 ? h & 0xffffff : h) === state.patternHash;
}

/** The pattern name an advertisement points at, among the names given; null if none matches. */
export function advertPatternName(state: AdvertState, knownNames: Iterable<string>): string | null {
  if (state.empty) return null;
  for (const n of knownNames) if (hashMatches(state, n)) return n;
  return null;
}

/** One line for a scan list: what the device is doing, as far as the app can tell. */
export function describeAdvert(state: AdvertState | null | undefined, knownNames: Iterable<string>): string {
  if (!state) return '';
  // Dark: what it would be playing doesn't matter.
  if (state.brightness === 0) return 'Off · 0% brightness';
  const bri = state.brightness === null ? '' : ` · ${Math.round((state.brightness / 255) * 100)}% brightness`;
  if (state.empty) return 'Nothing playing' + bri;
  const name = advertPatternName(state, knownNames);
  if (state.cycling) return (name ? `Cycling · now ${name}` : 'Cycling') + bri;
  // A pattern the app doesn't know: nothing useful to say about it, so just the brightness.
  if (!name) return bri.replace(/^ · /, '');
  return `Playing ${name}` + bri;
}
