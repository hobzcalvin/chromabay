import { describe, expect, it } from 'vitest';
import { decode } from '@msgpack/msgpack';
import { encodeLedConfig, LedChipsets, makeUsbMatrix, type LedStripConfig } from '$lib/ble';

describe('USB matrix strip', () => {
  it('needs no pins and is always 32x32, whatever the strip was before', () => {
    const strip: LedStripConfig = {
      chipset: LedChipsets.APA102_SPI, pin: null as never, clockPin: 7, numLeds: 60, colorOrder: 2, rmtChannel: 0,
      width: 0, height: 0, orientation: 8, usbStatus: 'connected', usbFps: 24,
    };
    makeUsbMatrix(strip);
    const [s] = (decode(encodeLedConfig({ globalBrightness: 20, strips: [strip] })) as any).strips;
    expect(s).toMatchObject({ cs: 75, pin: 0, num: 1024, w: 32, h: 32, ort: 0, co: 0 });
    expect('ust' in s || 'ufps' in s).toBe(false);
  });
});
