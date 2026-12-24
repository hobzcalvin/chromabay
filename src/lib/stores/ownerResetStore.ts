// The device whose owner is about to be removed by someone at the device: set it to open the
// dialog (OwnerResetDialog, on the Devices page).
import { writable } from 'svelte/store';

export interface OwnerReset {
  deviceId: string;
  name: string;
  buttons?: { btn: number; boot: number };
  /** Connects to it again, for when it isn't connected (it doesn't let this app in, or it was just switched off and on). */
  connect: () => Promise<void>;
}
export const ownerReset = writable<OwnerReset | null>(null);
