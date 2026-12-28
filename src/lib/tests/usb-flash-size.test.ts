import { describe, expect, it } from 'vitest';
import { ESPLoader } from 'esptool-js';
import { manifestFamily, pickBuildByFlashSize, S3_4MB_FAMILY } from '$lib/usbFlashSize';

describe('USB installer: build by flash size', () => {
  it('gives a small S3 its own build and leaves everything else alone', () => {
    expect(manifestFamily('ESP32-S3', 4096)).toBe(S3_4MB_FAMILY);
    expect(manifestFamily('ESP32-S3', 8192)).toBe('ESP32-S3');
    expect(manifestFamily('ESP32-S3', 16384)).toBe('ESP32-S3');
    expect(manifestFamily('ESP32-S3', undefined)).toBe('ESP32-S3');
    expect(manifestFamily('ESP32-C3', 4096)).toBe('ESP32-C3');
    expect(manifestFamily('ESP32', 4096)).toBe('ESP32');
  });

  // The real esptool-js class, so an upgrade that renames what this hooks into fails here.
  it('shows esp-web-tools the small build, and esptool-js the real chip while writing', async () => {
    let writingAs = '';
    class Fake extends ESPLoader {}
    Fake.prototype.writeFlash = async function () { writingAs = this.chip.CHIP_NAME; };
    pickBuildByFlashSize(Fake);
    const board = async (id: number) => {
      const l = Object.create(Fake.prototype);
      Object.assign(l, { chip: { CHIP_NAME: 'ESP32-S3' }, debug() {}, info() {}, readFlashId: async () => id });
      const full = new ESPLoader({ transport: { getInfo: () => '' } as never, baudrate: 115200, romBaudrate: 115200 });
      l.DETECTED_FLASH_SIZES = (full as any).DETECTED_FLASH_SIZES;
      l.DETECTED_FLASH_SIZES_NUM = (full as any).DETECTED_FLASH_SIZES_NUM;
      await l.flashId();
      const seen = l.chip.CHIP_NAME;
      await l.writeFlash({});
      return [seen, writingAs];
    };
    expect(await board(0x164020)).toEqual([S3_4MB_FAMILY, 'ESP32-S3']); // the XMC 4 MB part
    expect(await board(0x174020)).toEqual(['ESP32-S3', 'ESP32-S3']);
  });
});
