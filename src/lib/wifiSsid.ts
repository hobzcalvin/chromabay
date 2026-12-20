// The name (SSID) of the WiFi network the phone is on, from the app's own native plugin
// (ios/App/App/AppDelegate.swift, android/app/src/main/java/com/revoltlabs/chromabay/WifiSsidPlugin.java). Both platforms give an app
// the SSID only with location permission; the plugin asks for it on the first currentSsid()
// call, so call that only when the user is about to type a network name. Browsers have no
// way to read it: there, available() is false.
import { Capacitor, registerPlugin } from '@capacitor/core';

export type SsidPermission = 'granted' | 'prompt' | 'denied';

interface WifiSsidPlugin {
  permission(): Promise<{ state: SsidPermission }>;
  currentSsid(): Promise<{ ssid: string | null; state: SsidPermission }>;
}

const WifiSsid = registerPlugin<WifiSsidPlugin>('WifiSsid');

export function ssidAvailable(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('WifiSsid');
}

export async function ssidPermission(): Promise<SsidPermission> {
  try { return (await WifiSsid.permission()).state; } catch { return 'denied'; }
}

/** The phone's current WiFi network name, or null (not on WiFi, no permission, not available). */
export async function currentSsid(): Promise<string | null> {
  try { return (await WifiSsid.currentSsid()).ssid || null; } catch { return null; }
}
