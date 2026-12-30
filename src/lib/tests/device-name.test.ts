// A renamed device shows its set name, not the Bluetooth name the browser remembered.
import { test, expect } from 'vitest';
import { get } from 'svelte/store';
import { addConnectedDevice, connectedDevices, updateDeviceInfo } from '../stores/deviceStore';

const nameOf = (id: string) => get(connectedDevices).get(id)?.name;

test('the name the device reports replaces the one it was connected under', () => {
  addConnectedDevice({ deviceId: 'd', name: 'ChromaBay_DA90', services: [], lastConnected: 1 });
  updateDeviceInfo('d', { fw_ver: '1', hw_ver: '1', name: 'ChromaBayLOY' });
  expect(nameOf('d')).toBe('ChromaBayLOY');
});

test('a device that reports no name keeps the one it was connected under', () => {
  addConnectedDevice({ deviceId: 'old', name: 'ChromaBay_1B44', services: [], lastConnected: 1 });
  updateDeviceInfo('old', { fw_ver: '1', hw_ver: '1' });
  expect(nameOf('old')).toBe('ChromaBay_1B44');
});
