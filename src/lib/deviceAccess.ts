// What this app may do on a device: everything on one without an owner or whose owner it is,
// otherwise what the owner lets others do (esp32/src/security.h, documentation/SECURITY.md). The
// device enforces it; this is for not offering, or sending by itself, what would be refused.
import { get } from 'svelte/store';
import { connectedDevices } from './stores/deviceStore';
import type { DeviceInfo } from './ble';

/** As security.h's Access. Each includes the ones before it. */
export const ACCESS = { nothing: 0, play: 1, patterns: 2, settings: 3, everything: 4 } as const;

/** Firmware level that has owners, "upgrades only" and the override. */
export const SECURITY_FEAT = 16;

export const ACCESS_LEVELS: { value: number; name: string; what: string }[] = [
  { value: ACCESS.nothing, name: 'Nothing', what: 'Other apps can’t use this device at all.' },
  { value: ACCESS.play, name: 'Play', what: 'Pick what’s playing, cycle, change brightness and move a pattern’s controls.' },
  { value: ACCESS.patterns, name: 'Patterns', what: 'Also add and remove the patterns stored on it.' },
  { value: ACCESS.settings, name: 'Settings', what: 'Also change its name, LEDs, WiFi and other settings.' },
  { value: ACCESS.everything, name: 'Everything', what: 'Also update its firmware. The device has no owner.' },
];
export const accessName = (level: number): string => ACCESS_LEVELS[level]?.name ?? 'Everything';

export function accessOf(info: Pick<DeviceInfo, 'sec' | 'acc'> | null | undefined): number {
  return info?.sec === 1 ? info.acc ?? ACCESS.nothing : ACCESS.everything;
}

/** For a connected device, from the info it was last read with. */
export const accessTo = (deviceId: string): number =>
  accessOf(get(connectedDevices).get(deviceId)?.deviceInfo as DeviceInfo | undefined);

/** Those of `deviceIds` that take a stored pattern (or its removal) from this app. */
export const takingPatterns = (deviceIds: string[]): string[] =>
  deviceIds.filter((id) => accessTo(id) >= ACCESS.patterns);

/** The one gesture that proves someone is at the device, for telling a person how. */
export function overrideSteps(at: { btn?: number; boot?: number } | null | undefined): string[] {
  const steps = ['Switch its power on for a second or two, then off. Do that twice, then switch it on a third time and leave it on.'];
  const hold = 'hold it for 5 seconds until the lights flash, then let go.';
  if ((at?.btn ?? -1) >= 0) steps.push(`Or use its button: within 10 seconds of switching it on, ${hold}`);
  else if ((at?.boot ?? -1) >= 0) steps.push(`Or use the BOOT button on the board: switch it on first, then within 10 seconds ${hold}`);
  return steps;
}
