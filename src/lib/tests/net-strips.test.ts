// Network strips: the target, port and start offset ride the LED config to the firmware under
// the keys it reads; the read-only status never goes back; and the helpers behind Find and
// "Copy shape from target" read the device's answers the way the firmware writes them.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { decode as msgpackDecode } from '@msgpack/msgpack';
import {
  encodeLedConfig, isNetworkChipset, validNetHost, shapeFromReport, NetworkProtocols, LedChipsets,
  type LedConfiguration, type LedStripConfig,
} from '$lib/ble';

const net = (o: Partial<LedStripConfig> = {}): LedStripConfig => ({
  chipset: LedChipsets.NET_DDP, pin: 0, clockPin: 0, numLeds: 120, colorOrder: 0, rmtChannel: 0,
  width: 120, height: 1, orientation: 0, host: 'porch.local', netPort: 0, netOffset: 0, ...o,
});
const wired = (o: Partial<LedStripConfig> = {}): LedStripConfig => ({
  chipset: LedChipsets.WS2812_RGB, pin: 13, clockPin: 0, numLeds: 60, colorOrder: 1, rmtChannel: 0,
  width: 60, height: 1, orientation: 0, ...o,
});
const sent = (strips: LedStripConfig[]) =>
  (msgpackDecode(encodeLedConfig({ globalBrightness: 200, strips } as LedConfiguration)) as any).strips;

describe('network strips in the LED config', () => {
  it('match the firmware chipset numbers and config keys', () => {
    const types = fs.readFileSync(path.resolve('esp32/src/led_types.h'), 'utf8');
    expect(types).toMatch(/NET_DDP\s*=\s*70/);
    expect(types).toMatch(/NET_ARTNET\s*=\s*71/);
    expect(types).toMatch(/NET_SACN\s*=\s*72/);
    const keys = fs.readFileSync(path.resolve('esp32/src/config_manager.h'), 'utf8');
    expect(keys).toMatch(/NET_HOST\s*=\s*"host"/);
    expect(keys).toMatch(/NET_PORT\s*=\s*"port"/);
    expect(keys).toMatch(/NET_OFFSET\s*=\s*"noff"/);
    for (const p of NetworkProtocols) expect(isNetworkChipset(p.chipset)).toBe(true);
    expect(isNetworkChipset(LedChipsets.WS2812_RGB)).toBe(false);
  });

  it('sends host, port and offset for a network strip, and nothing of the kind for a wired one', () => {
    const [w, n] = sent([wired(), net({ host: ' 10.0.0.9 ', netPort: 4049.4, netOffset: 300, chipset: LedChipsets.NET_ARTNET })]);
    expect('host' in w || 'port' in w || 'noff' in w).toBe(false);
    expect(n).toMatchObject({ cs: 71, host: '10.0.0.9', port: 4049, noff: 300, pin: 0 });
  });

  it('never sends the device-reported status back', () => {
    const [n] = sent([net({ netStatus: '10.0.0.9', netFrames: 1234 })]);
    expect('nst' in n || 'nfr' in n).toBe(false);
  });

  it('needs no pin, but does need a target', () => {
    expect(() => sent([net({ pin: null as any })])).not.toThrow();
    expect(() => sent([net({ host: '' })])).toThrow(/where to send/);
    expect(() => sent([net({ host: 'http://x' })])).toThrow(/where to send/);
  });
});

describe('validNetHost', () => {
  it('takes IPv4 addresses and DNS / mDNS names', () => {
    for (const h of ['192.168.1.20', 'wled-porch.local', 'lights', 'a.b.c']) expect(validNetHost(h)).toBe(true);
  });
  it('refuses URLs, ports, bad addresses and blanks', () => {
    for (const h of ['', '   ', 'http://x.local', 'x.local:80', '300.1.1.1', '-x.local', 'a..b', undefined]) {
      expect(validNetHost(h as any)).toBe(false);
    }
  });
});

describe('shapeFromReport', () => {
  it('keeps one ChromaBay strip’s grid', () => {
    const r = { shape: { v: 1, strips: [{ num: 256, w: 16, h: 16, ort: 0 }] }, host: 'a.local', kind: 'chromabay' };
    expect(shapeFromReport(r)).toEqual({ numLeds: 256, width: 16, height: 16, kind: 'chromabay' });
  });
  it('lines several strips up end to end, leaving out the target’s own network strips', () => {
    const r = { shape: { strips: [{ num: 60, w: 60, h: 1 }, { num: 500, w: 500, h: 1, net: 1 }, { num: 40, w: 8, h: 5 }] }, kind: 'chromabay' };
    expect(shapeFromReport(r)).toEqual({ numLeds: 100, width: 100, height: 1, kind: 'chromabay' });
  });
  it('reads WLED’s count and matrix', () => {
    expect(shapeFromReport({ shape: { strips: [{ num: 300 }] }, kind: 'wled' })).toEqual({ numLeds: 300, width: 300, height: 1, kind: 'wled' });
    expect(shapeFromReport({ shape: { strips: [{ num: 256, w: 32, h: 8 }] }, kind: 'wled' })).toEqual({ numLeds: 256, width: 32, height: 8, kind: 'wled' });
  });
  it('is null when the target didn’t say', () => {
    expect(shapeFromReport({ shape: null, host: 'x' })).toBeNull();
    expect(shapeFromReport(null)).toBeNull();
  });
});
