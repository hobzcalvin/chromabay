// The USB installer picks a build by chip family alone (esp-web-tools), but an ESP32-S3 comes
// with 4, 8 or 16 MB of flash, and an image made for more flash than the board has boot-loops:
// "Detected size(4096k) smaller than the size in the binary image header(8192k)". So the
// manifest lists the S3 twice, and this makes esp-web-tools ask for the small one when the
// board turns out to have less than 8 MB. The other chips have one 4 MB build, which runs on
// anything bigger.
//
// Only a USB install needs this. Over-the-air updates send the app alone, and the same S3 app
// runs on every flash size.
import type { ESPLoader } from 'esptool-js';

/** The chipFamily of the manifest entry for ESP32-S3 boards with 4 MB of flash. */
export const S3_4MB_FAMILY = 'ESP32-S3-4MB';

/** The manifest's chipFamily for a chip with this much flash (undefined = couldn't tell). */
export function manifestFamily(chipName: string, flashKb: number | undefined): string {
  return chipName === 'ESP32-S3' && flashKb !== undefined && flashKb < 8192 ? S3_4MB_FAMILY : chipName;
}

type Loader = Pick<ESPLoader, 'chip' | 'flashId' | 'getFlashSize' | 'writeFlash'>;

/** Teach esptool-js's loader class (the one esp-web-tools uses) the above. Idempotent. */
export function pickBuildByFlashSize(LoaderClass: { prototype: Loader }): void {
  const proto = LoaderClass.prototype as Loader & { __byFlashSize?: true };
  if (proto.__byFlashSize) return;
  proto.__byFlashSize = true;
  const realChip = new WeakMap<object, Loader['chip']>();
  const { flashId, writeFlash } = proto;

  // esp-web-tools calls flashId() and then looks chip.CHIP_NAME up in the manifest.
  proto.flashId = async function (this: Loader) {
    await flashId.call(this as ESPLoader);
    const chip = this.chip;
    const family = manifestFamily(chip.CHIP_NAME, await this.getFlashSize());
    if (family === chip.CHIP_NAME) return;
    realChip.set(this, chip);
    this.chip = Object.create(chip, { CHIP_NAME: { value: family } });
  };
  // esptool-js itself goes by the real name while it writes.
  proto.writeFlash = async function (this: Loader, options) {
    this.chip = realChip.get(this) ?? this.chip;
    return writeFlash.call(this as ESPLoader, options);
  };
}
