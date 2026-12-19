import { describe, it, expect } from 'vitest';
import { patternNameHash, parseAdvertState, describeAdvert } from '$lib/advertState';

function payload(format: number, flags: number, hash: number): Record<string, DataView> {
  const b = new Uint8Array(6);
  const dv = new DataView(b.buffer);
  b[0] = format; b[1] = flags; dv.setUint32(2, hash, true);
  return { '65535': dv };
}

describe('advertised device state', () => {
  it('hashes names like the firmware (FNV-1a 32 over UTF-8)', () => {
    expect(patternNameHash('')).toBe(2166136261);
    expect(patternNameHash('a')).toBe(0xe40c292c);
    expect(patternNameHash('Fire 🔥')).toBe(patternNameHash('Fire 🔥'));
    expect(patternNameHash('Fire')).not.toBe(patternNameHash('fire'));
  });

  it('reads format 1 and names the pattern from known names', () => {
    const s = parseAdvertState(payload(1, 0, patternNameHash('Rainbow')));
    expect(s).toEqual({ cycling: false, live: false, empty: false, patternHash: patternNameHash('Rainbow'), hashBits: 32, brightness: null });
    expect(describeAdvert(s, ['Fire', 'Rainbow'])).toBe('Playing Rainbow');
    expect(describeAdvert(s, ['Fire'])).toBe('');
    expect(describeAdvert(parseAdvertState(payload(1, 1, patternNameHash('Fire'))), ['Fire'])).toBe('Cycling · now Fire');
    expect(describeAdvert(parseAdvertState(payload(1, 4, patternNameHash(''))), ['Fire'])).toBe('Nothing playing');
  });

  it('reads format 2: brightness and a 24-bit name hash', () => {
    const v2 = (flags: number, bri: number, name: string) => {
      const h = patternNameHash(name);
      return { '65535': new DataView(new Uint8Array([2, flags, bri, h & 255, (h >> 8) & 255, (h >> 16) & 255]).buffer) };
    };
    const s = parseAdvertState(v2(0, 255, 'Rainbow'));
    expect(s?.brightness).toBe(255);
    expect(describeAdvert(s, ['Fire', 'Rainbow'])).toBe('Playing Rainbow · 100% brightness');
    expect(describeAdvert(s, ['Fire'])).toBe('100% brightness');
    expect(describeAdvert(parseAdvertState(v2(1, 102, 'Fire')), ['Fire'])).toBe('Cycling · now Fire · 40% brightness');
    expect(describeAdvert(parseAdvertState(v2(4, 0, '')), [])).toBe('Off · 0% brightness');
    expect(describeAdvert(parseAdvertState(v2(1, 0, 'Fire')), ['Fire'])).toBe('Off · 0% brightness');
  });

  it('ignores formats it does not know and other companies', () => {
    expect(parseAdvertState(payload(3, 0, 1))).toBeNull();
    expect(parseAdvertState({ '76': new DataView(new Uint8Array(6).buffer) })).toBeNull();
    expect(parseAdvertState(undefined)).toBeNull();
  });
});
