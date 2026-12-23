// Read everything ChromaBay can use from a WLED that is still running WLED, over the network:
// its configuration, matrix gaps, ledmap, presets and custom palettes. WLED answers any page
// (Access-Control-Allow-Origin: *), so all it takes is a connection to it: the app has one, and
// so has a Chromium browser once the person allows local network access.
import { Capacitor } from '@capacitor/core';
import { canUseWebWifi } from './localNetworkAccess';
import { isWledPresets } from './wledPresets';
import type { WledFiles } from './wledImport';

export interface WledDump {
  cfg: unknown;
  files: WledFiles;
  /** From /json/info: the chip ("esp32", "ESP32-S3", "esp8266"...), version and name. */
  arch?: string;
  version?: string;
  name?: string;
}

/** Can this page talk to a device on the local network at all? */
export function canFetchFromWled(): boolean {
  if (Capacitor.getPlatform() !== 'web') return true;
  return typeof location !== 'undefined' && canUseWebWifi(location.protocol, navigator.userAgent);
}

/** "http://wled-desk.local/" → "wled-desk.local". Null when it isn't an address. */
export function wledHost(input: string): string | null {
  const h = input.trim().replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '');
  return /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(h) ? h : null;
}

/** ESP8266 boards can't run ChromaBay, so they can't be converted (their settings can be used). */
export const isEsp8266 = (arch: string | undefined) => !!arch && /8266/.test(arch);

/** WLED's `arch` → the chip name in ChromaBay's firmware list; undefined when there's no build for it. */
export function wledChip(arch: string | undefined): string | undefined {
  const a = (arch ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return ({ esp32: 'esp32', esp32s3: 'esp32s3', esp32c3: 'esp32c3' } as Record<string, string>)[a];
}

async function getJson(host: string, path: string, timeoutMs = 8000): Promise<{ ok: boolean; status: number; json?: any }> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const init: RequestInit & { targetAddressSpace?: string } = { signal: ctl.signal, cache: 'no-store' };
    // On an https page: tells Chromium this is a local device, so http is allowed.
    if (typeof location !== 'undefined' && location.protocol === 'https:' && Capacitor.getPlatform() === 'web') init.targetAddressSpace = 'local';
    const r = await fetch(`http://${host}${path}`, init);
    if (!r.ok) return { ok: false, status: r.status };
    const text = await r.text();
    try { return { ok: true, status: r.status, json: JSON.parse(text) }; } catch { return { ok: false, status: r.status }; }
  } finally { clearTimeout(timer); }
}

/** Read a WLED's settings. Throws, in words for the person, when there's no reading them. */
export async function fetchFromWled(address: string, onProgress?: (what: string) => void): Promise<WledDump> {
  const host = wledHost(address);
  if (!host) throw new Error("That isn't an address. Use the one that opens WLED in a browser, like 192.168.1.20 or wled-desk.local.");
  onProgress?.('settings');
  let info, cfg;
  try {
    info = await getJson(host, '/json/info');
    cfg = await getJson(host, '/json/cfg');
  } catch {
    throw new Error(`Couldn't reach ${host}. Check the address, and that this device is on the same network.`);
  }
  if (!cfg.ok || !Array.isArray(cfg.json?.hw?.led?.ins)) {
    if (cfg.status === 401 || cfg.status === 403 || cfg.json?.error) throw new Error("WLED's settings are locked with a PIN. Unlock them in WLED (open Config and enter the PIN), then try again.");
    throw new Error(`${host} answered, but not like a WLED.`);
  }
  // One at a time: a WLED serves few requests at once. Files it doesn't have answer 404.
  const optional = async (path: string) => {
    try { const r = await getJson(host, path); return r.ok ? r.json : undefined; } catch { return undefined; }
  };
  const files: WledFiles = {};
  onProgress?.('layout');
  const ledmap = await optional('/ledmap.json');
  if (Array.isArray(ledmap?.map)) files.ledmap = ledmap;
  if (cfg.json.hw.led.matrix?.panels?.length) {
    const gaps = await optional('/2d-gaps.json');
    if (Array.isArray(gaps)) files.gaps = gaps;
  }
  onProgress?.('presets');
  const presets = await optional('/presets.json');
  if (isWledPresets(presets)) files.presets = presets;
  const palettes = Math.min(10, Number(info.json?.cpalcount) || 0);
  for (let k = 0; k < palettes; k++) {
    const p = await optional(`/palette${k}.json`);
    if (p) (files.palettes ??= [])[k] = p;
  }
  const text = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  return { cfg: cfg.json, files, arch: text(info.json?.arch), version: text(info.json?.ver), name: text(info.json?.name) };
}
