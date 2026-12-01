// GPIOs a setting may offer on each chip: the ones that exist, minus the flash bus (using one of
// those crashes the board; the firmware refuses them too). Same list AudioSettings uses.
const GPIOS: Record<string, number[]> = {
  esp32: [...Array(40).keys()].filter((g) => ![6, 7, 8, 9, 10, 11, 20, 24, 28, 29, 30, 31].includes(g)),
  esp32s3: [...Array(49).keys()].filter((g) => g <= 21 || g >= 33),
  esp32c3: [...Array(22).keys()].filter((g) => g < 12 || g > 17),
};
export function gpioChoices(chip?: string): number[] {
  return GPIOS[chip ?? ''] ?? GPIOS.esp32;
}
/** Classic ESP32 GPIO 34-39 are inputs only (fine for sensing, not for driving anything). */
export function isInputOnly(chip: string | undefined, g: number): boolean {
  return (chip ?? 'esp32') === 'esp32' && g >= 34;
}
