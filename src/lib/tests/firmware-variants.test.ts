import { describe, expect, it } from 'vitest';
import { resolveFirmware, LEGACY_OTA_SLOT_BYTES, type FirmwareRegistryEntry } from '$lib/ble';

const entry = (over: Partial<FirmwareRegistryEntry>): FirmwareRegistryEntry => ({
  version: 'fwv0.1.200', chip: 'esp32', hardwareVersion: 'hwv0.0.1', path: 'p', signaturePath: 's', date: '2026-12-20T00:00:00Z', ...over,
});
const full = entry({ wifi: true, size: 1_585_888, path: 'firmware.bin' });
const small = entry({ wifi: true, size: 1_553_000, path: 'firmware-small.bin' });
const nowifi = entry({ wifi: false, size: 950_000, path: 'firmware-nowifi.bin' });
const reg = [full, small, nowifi];
const pick = (slot?: number, r = reg) => resolveFirmware(r, 'esp32', 'hwv0.0.1', slot);

describe('which build a device is offered', () => {
  it('the full WiFi build where it fits', () => {
    expect(pick(0x1c0000)).toMatchObject({ recommended: full, wifiFits: true });
  });
  it('the small WiFi build on a board converted from WLED (1.5 MB slots)', () => {
    expect(pick(0x180000)).toMatchObject({ recommended: small, wifi: small, nowifi, wifiFits: true });
  });
  it('no WiFi on the oldest partition table, or when the slot is unknown', () => {
    expect(pick(LEGACY_OTA_SLOT_BYTES)).toMatchObject({ recommended: nowifi, wifiFits: false });
    expect(pick()).toMatchObject({ recommended: nowifi, wifiFits: false });
  });
  it('releases with one WiFi build work as before', () => {
    expect(pick(0x180000, [full, nowifi])).toMatchObject({ recommended: nowifi, wifi: full, wifiFits: false });
    expect(pick(0x1c0000, [full, nowifi]).recommended).toBe(full);
  });
  it('whatever order the registry lists them in', () => {
    expect(pick(0x1c0000, [nowifi, small, full]).recommended).toBe(full);
  });
});
