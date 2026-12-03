// 4-wire LED strips over hardware SPI: the clock-rate setting ("khz") rides the LED config both
// ways, the device's read-only driver report ("drv") is read but never sent back, and the pin
// checks behind the LED settings notes know each chip's unusable GPIOs.
import { describe, expect, it } from 'vitest';
import { decode as msgpackDecode } from '@msgpack/msgpack';
import { encodeLedConfig, defaultSpiKhz, outputPinProblem, LedChipsets, type LedConfiguration, type LedStripConfig } from '$lib/ble';

const apa = (o: Partial<LedStripConfig> = {}): LedStripConfig => ({
  chipset: LedChipsets.APA102_SPI, pin: 19, clockPin: 18, numLeds: 256, colorOrder: 0, rmtChannel: 0,
  width: 16, height: 16, orientation: 0, ...o,
});
const sent = (strips: LedStripConfig[]) =>
  (msgpackDecode(encodeLedConfig({ globalBrightness: 8, strips } as LedConfiguration)) as any).strips;

describe('4-wire SPI settings in the LED config', () => {
  it('sends khz only when the strip has one, as an integer in range', () => {
    const [plain, set, wild] = sent([apa(), apa({ spiKhz: 4000 }), apa({ spiKhz: 1e6 })]);
    expect('khz' in plain).toBe(false); // older firmware's configs round-trip unchanged
    expect(set.khz).toBe(4000);
    expect(wild.khz).toBe(65535);
  });

  it('never sends the device-reported driver back', () => {
    const [s] = sent([apa({ driver: 'spi', spiKhz: 0 })]);
    expect('drv' in s).toBe(false);
    expect(s.khz).toBe(0);
  });

  it('defaults match the firmware (APA102 2 MHz, SK9822 10 MHz)', () => {
    expect(defaultSpiKhz(LedChipsets.APA102_SPI)).toBe(2000);
    expect(defaultSpiKhz(LedChipsets.SK9822_SPI)).toBe(10000);
  });
});

describe('outputPinProblem', () => {
  it('classic ESP32: flash pins, input-only pins and missing GPIOs', () => {
    expect(outputPinProblem('esp32', 19)).toBeNull();
    expect(outputPinProblem('esp32', 18)).toBeNull();
    expect(outputPinProblem('esp32', 6)).toMatch(/flash/);
    expect(outputPinProblem('esp32', 35)).toMatch(/input-only/);
    expect(outputPinProblem('esp32', 20)).toMatch(/does not exist/);
    expect(outputPinProblem('esp32', 40)).toMatch(/does not exist/);
  });
  it('ESP32-S3 and C3', () => {
    expect(outputPinProblem('esp32s3', 48)).toBeNull();
    expect(outputPinProblem('esp32s3', 27)).toMatch(/flash/);
    expect(outputPinProblem('esp32s3', 23)).toMatch(/does not exist/);
    expect(outputPinProblem('esp32c3', 10)).toBeNull();
    expect(outputPinProblem('esp32c3', 14)).toMatch(/flash/);
    expect(outputPinProblem('esp32c3', 22)).toMatch(/does not exist/);
  });
  it('says nothing when the chip or pin is unknown', () => {
    expect(outputPinProblem(undefined, 35)).toBeNull();
    expect(outputPinProblem('esp32', null)).toBeNull();
  });
});
