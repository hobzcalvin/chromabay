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
/** What to know before wiring a button to this pin, or '' when there's nothing to say. */
export function buttonPinNote(chip: string | undefined, g: number): string {
  const c = chip && GPIOS[chip] ? chip : 'esp32';
  if (isInputOnly(chip, g)) return `GPIO ${g} has no built-in pull-up: add a resistor (about 10 kΩ) from it to 3.3 V.`;
  if ((c === 'esp32s3' && (g === 19 || g === 20)) || (c === 'esp32c3' && (g === 18 || g === 19)))
    return `GPIO ${g} is a USB data pin: the board's own USB port may stop working as a serial port while a button has it.`;
  if ((c === 'esp32' && (g === 1 || g === 3)) || (c === 'esp32s3' && (g === 43 || g === 44)) || (c === 'esp32c3' && (g === 20 || g === 21)))
    return `GPIO ${g} is the serial port, which prints as the board starts. Another pin is safer if you have one.`;
  const strapping: Record<string, number[]> = { esp32: [0, 2, 5, 12, 15], esp32s3: [0, 3, 45, 46], esp32c3: [2, 8, 9] };
  if (strapping[c].includes(g)) return `The chip checks GPIO ${g} as it starts, so don't hold this button while powering on.`;
  return '';
}
/** Classic ESP32 GPIO 34-39 are inputs only (fine for sensing, not for driving anything). */
export function isInputOnly(chip: string | undefined, g: number): boolean {
  return (chip ?? 'esp32') === 'esp32' && g >= 34;
}
