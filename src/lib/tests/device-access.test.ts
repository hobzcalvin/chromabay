import { describe, expect, it } from 'vitest';
import { ACCESS, ACCESS_LEVELS, accessOf, overrideSteps, takingPatterns } from '../deviceAccess';
import { imageVersion, isDowngrade } from '../firmwareVersion';
import { addConnectedDevice, updateDeviceInfo } from '../stores/deviceStore';

describe('what this app may do on a device', () => {
  it('is everything without an owner, and what the device says with one', () => {
    expect(accessOf(undefined)).toBe(ACCESS.everything);          // older firmware, or not read yet
    expect(accessOf({ sec: 1, acc: 1 })).toBe(ACCESS.play);
    expect(accessOf({ sec: 1 })).toBe(ACCESS.nothing);
    ACCESS_LEVELS.forEach((l, i) => expect(l.value).toBe(i));     // indexed by level
  });

  it('leaves out devices that store nothing for this app', () => {
    for (const [id, acc] of [['guest', 1], ['mine', 4], ['helper', 2]] as const) {
      addConnectedDevice({ deviceId: id, name: id, services: [], lastConnected: 0 });
      updateDeviceInfo(id, { sec: 1, acc } as any);
    }
    expect(takingPatterns(['guest', 'mine', 'helper'])).toEqual(['mine', 'helper']);
  });

  it('explains only the buttons a device has', () => {
    expect(overrideSteps({ btn: -1, boot: -1 })).toHaveLength(1);
    expect(overrideSteps({ btn: 42, boot: 0 })[1]).toMatch(/its button/);
    expect(overrideSteps({ btn: -1, boot: 0 })[1]).toMatch(/BOOT.*switch it on first/);
  });
});

// The same cases as esp32/test/fw_version_test.cpp: the app and the device have to agree.
describe('firmware versions only go up', () => {
  it('compares as the device does', () => {
    expect(isDowngrade('fwv0.1.200', 'fwv0.1.199')).toBe(true);
    expect(isDowngrade('fwv0.1.200', 'fwv0.1.200')).toBe(false);
    expect(isDowngrade('fwv0.1.99', 'fwv0.1.100')).toBe(false);   // numbers, not text
    expect(isDowngrade('fwv0.1.200-audio', 'fwv0.1.150')).toBe(true); // off a channel, onto an older main
    expect(isDowngrade('fwv0.1.200', null)).toBe(true);
    expect(isDowngrade('dev', 'fwv0.1.1')).toBe(false);
    expect(isDowngrade('fwv0.1.200', 'dev')).toBe(true);
  });

  it('finds the version in an image, past the bare tag', () => {
    const image = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0)).buffer;
    expect(imageVersion(image('\xe9\x01\x01CBFW=\0junk\x01\x01CBFW=fwv0.1.7-audio\0more'))).toBe('fwv0.1.7-audio');
    expect(imageVersion(image('\xe9 CBFW=fwv0.1.7\0'))).toBeNull();
    expect(imageVersion(new ArrayBuffer(0))).toBeNull();
  });
});
