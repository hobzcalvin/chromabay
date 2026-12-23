// Switching a light from WLED to ChromaBay keeps its settings, without anyone asking for it.
//
// Where the settings come from, in order:
//  1. The device itself. Converting over the air rewrites only the app, so WLED's filesystem,
//     with its cfg.json, ledmap.json, presets.json and so on, is still there on ChromaBay's first
//     boot. Firmware feat >= 8 says so ("wled":1 in device info) and serves the first two, feat
//     >= 15 the rest; once applied, the app tells it to retire them so this happens once.
//  2. A copy the in-app converter saved just before flashing (for a board whose filesystem
//     didn't survive), applied to the first factory-fresh ChromaBay device that connects soon
//     after. It also fills in the files that older firmware doesn't serve.
// Applied: LED outputs (chipset, pins, counts, color order, gamma), how they're arranged (panels,
// gaps, ledmap), brightness, current limit, name, button and relay pins, the AudioReactive
// usermod's microphone, on/off times, network streaming, WiFi network, and presets as patterns.
import { get } from 'svelte/store';
import {
  getDeviceInfo, readWledFile, readWledFileInParts, keepWledWifi, retireWledFiles, setLedConfiguration, setDeviceName,
  setButtonPin, writeDeviceSettings, writePowerSettings, uploadStripLayout, writeAudioSettings, sendSinglePatternToDevice,
  WLED_FILES, WLED_MORE_FILES, WLED_IMPORT_FEAT, WLED_FULL_IMPORT_FEAT, NETWORK_OUTPUT_FEAT, type DeviceInfo,
} from './ble';
import {
  wledConfigToChromaBay, describeWledImport, loadSavedWledFiles, clearSavedWledImport, withoutNetworkStrips,
  type WledFiles, type WledImport,
} from './wledImport';
import { wledPresetsToChromaBay, type WledPresets } from './wledPresets';
import type { SerializedPattern } from './patternSerializer';

/** A name ChromaBay gives a device on first boot ("ChromaBay_1B44"), i.e. nobody has named it. */
export const isFactoryName = (name: string | undefined): boolean => !!name && /^ChromaBay_[0-9A-Fa-f]{4}$/.test(name);
const SAVED_IMPORT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const attempted = new Set<string>();

export interface WledMigrationResult {
  summary: string;
  warnings: string[];
  source: 'device' | 'saved';
  /** Presets came along: put them on the device and show the one WLED started with. Takes a
   *  while over Bluetooth, so it's a step of its own. Returns what went wrong, if anything. */
  installPresets?: () => Promise<string[]>;
}

/**
 * If this device is fresh from WLED, apply WLED's settings to it. Returns what was applied,
 * or null when there was nothing to do. Never throws; runs at most once per device per session.
 */
export async function migrateFromWledIfNeeded(deviceId: string, info?: DeviceInfo | null): Promise<WledMigrationResult | null> {
  if (attempted.has(deviceId)) return null;
  attempted.add(deviceId);
  try {
    const di = info ?? (await getDeviceInfo(deviceId));
    const feat = di?.feat ?? 1;
    let imp: WledImport | null = null;
    let source: 'device' | 'saved' = 'device';
    let saved = loadSavedWledFiles();
    if (saved && Date.now() - saved.savedAt >= SAVED_IMPORT_MAX_AGE_MS) saved = null;
    if (feat >= WLED_IMPORT_FEAT && di?.wled === 1) {
      const cfg = await readWledFile(deviceId, WLED_FILES.CFG);
      if (cfg) {
        // The copy saved before converting, if it's this same light's.
        if (saved && !sameOutputs(saved.cfg, cfg)) saved = null;
        const files: WledFiles = { ...saved?.files };
        files.ledmap = (await readWledFile(deviceId, WLED_FILES.LEDMAP)) ?? files.ledmap;
        if (feat >= WLED_FULL_IMPORT_FEAT) Object.assign(files, await readMoreWledFiles(deviceId, cfg));
        imp = wledConfigToChromaBay(cfg, files);
      }
    }
    if (!imp && saved && isFactoryName(di?.name)) {
      imp = wledConfigToChromaBay(saved.cfg, saved.files);
      source = 'saved';
    }
    if (!imp) return null;

    const warnings = [...imp.warnings, ...await applyWledImport(deviceId, imp, { rename: isFactoryName(di?.name), info: di })];
    let wifi = false;
    if (source === 'device' && feat >= WLED_FULL_IMPORT_FEAT && imp.ssid) wifi = await keepWledWifi(deviceId).catch(() => false);
    const install = imp.presets ? await saveWledPatterns(imp.presets, imp.bootPreset) : null;
    if (source === 'device') await retireWledFiles(deviceId).catch(() => {});
    if (saved) clearSavedWledImport();
    return {
      summary: describeWledImport(imp) + (wifi ? `, WiFi “${imp.ssid}” (Bluetooth stays on until you switch)` : ''),
      warnings, source,
      ...(install ? { installPresets: () => install(deviceId) } : {}),
    };
  } catch (e) {
    console.warn('[WLED migration] skipped:', e);
    attempted.delete(deviceId); // a failed read can be retried on the next connect
    return null;
  }
}

const outputsOf = (cfg: unknown): string => {
  try { return JSON.stringify((typeof cfg === 'string' ? JSON.parse(cfg) : (cfg as any))?.hw?.led?.ins); } catch { return ''; }
};
const sameOutputs = (a: unknown, b: unknown) => !!outputsOf(a) && outputsOf(a) === outputsOf(b);

const isJson = (t: string) => { try { JSON.parse(t); return true; } catch { return false; } };
/** The files only newer firmware serves; what couldn't be read is left out. */
async function readMoreWledFiles(deviceId: string, cfg: string): Promise<WledFiles> {
  const read = async (file: number): Promise<string | undefined> => {
    for (let attempt = 0; attempt < 2; attempt++) {
      const t = await readWledFileInParts(deviceId, file).catch(() => null);
      if (!t) return undefined;
      if (isJson(t)) return t; // a part can get mixed up with a late resend of the one before
    }
    return undefined;
  };
  const out: WledFiles = {};
  if (/"panels"/.test(cfg)) { const gaps = await read(WLED_MORE_FILES.GAPS); if (gaps) out.gaps = gaps; }
  const presets = await read(WLED_MORE_FILES.PRESETS);
  if (presets) {
    out.presets = presets;
    // Custom palettes, numbered from 0 without gaps. Only if a preset uses one: they count down
    // from 255 (200 in WLED 0.16).
    if ([...presets.matchAll(/"pal":\s*(\d+)/g)].some((m) => +m[1] >= 190)) {
      const palettes: string[] = [];
      for (let k = 0; k < 10; k++) {
        const t = await read(WLED_MORE_FILES.PALETTE0 + k);
        if (!t) break;
        palettes.push(t);
      }
      if (palettes.length) out.palettes = palettes;
    }
  }
  return out;
}

export interface ApplyWledOptions {
  rename: boolean;
  info?: DeviceInfo | null;
  /** The LED config, name and button pin are already written (the Import panel does that). */
  configDone?: boolean;
  /** Take away custom layouts of strips that no longer need one. */
  clearLayouts?: boolean;
  onLayout?: (strip: number, layout: { width: number; height: number; map: number[] } | null) => void;
}

/** Write an import to a device: everything but the presets. Returns what couldn't be written. */
export async function applyWledImport(deviceId: string, full: WledImport, opts: ApplyWledOptions): Promise<string[]> {
  const failed: string[] = [];
  const attempt = async (what: string, work: () => Promise<unknown>) => {
    try { await work(); } catch (e) {
      console.warn(`[WLED migration] ${what}:`, e);
      failed.push(`Couldn't write the ${what} to the device.`);
    }
  };
  const info = opts.info;
  const imp = (info?.feat ?? 1) >= NETWORK_OUTPUT_FEAT ? full : withoutNetworkStrips(full);
  if (imp !== full) failed.push('This firmware is too old for outputs to other devices; update it and import again.');
  if (!opts.configDone) {
    if (!imp.config.strips.length) throw new Error('nothing this firmware can drive');
    await setLedConfiguration(deviceId, imp.config);
    if (opts.rename && imp.name) await attempt('name', () => setDeviceName(deviceId, imp.name!.slice(0, 31)));
    if (imp.buttonPin !== undefined && imp.buttonPin >= 0 && imp.buttonPin <= 48) {
      await attempt('button pin', () => setButtonPin(deviceId, imp.buttonPin!));
    }
  }
  // Firmware before feat 10 ignores the relay's keys, so they're safe to send unconditionally.
  const settings = { ...imp.settings, ...(imp.relay && imp.relay.pin <= 48 ? { rly: imp.relay.pin, rlyinv: imp.relay.inverted } : {}) };
  if (Object.keys(settings).length) await attempt('schedule, streaming and relay settings', () => writeDeviceSettings(deviceId, settings));
  for (const [i] of imp.config.strips.entries()) {
    const layout = imp.layouts.find((l) => l.strip === i)?.layout ?? null;
    if (!layout && !opts.clearLayouts) continue;
    await attempt(`layout of strip ${i + 1}`, async () => {
      await uploadStripLayout(deviceId, i, layout);
      opts.onLayout?.(i, layout);
    });
  }
  if (imp.power) {
    if (info?.power === 1) await attempt('current limit', () => writePowerSettings(deviceId, imp.power!));
    else failed.push(`WLED limited the LEDs to ${imp.power.maxma} mA; this firmware has no current limit, so mind the brightness.`);
  }
  // After the LED config, so the device checks the mic pins against the LED pins it now has.
  if (imp.audio && info?.audio === 1) await attempt('microphone settings', () => writeAudioSettings(deviceId, imp.audio!));
  return failed;
}

/**
 * Put imported presets in My Patterns. One that is already there, unchanged, isn't added again.
 * Returns a function that then puts them in a device's library, and shows what WLED showed at
 * power-on if this is the only device connected.
 */
export async function saveWledPatterns(presets: WledPresets, bootPreset?: number): Promise<((deviceId: string) => Promise<string[]>) | null> {
  if (!presets.patterns.length) return null;
  const { patterns, loadPatterns, importLibraryPattern } = await import('./stores/patternsStore');
  if (!get(patterns).length) await loadPatterns();
  const names = new Map<number, string>();
  for (const { id, pattern } of presets.patterns) {
    const nodes = JSON.stringify(pattern.nodes), base = pattern.meta.name ?? '';
    const have = get(patterns).find((p) => p.meta?.name?.startsWith(base) && JSON.stringify(p.nodes) === nodes);
    names.set(id, have?.meta.name ?? (await importLibraryPattern(pattern)).name);
  }
  const byId = (id: number): SerializedPattern | undefined => get(patterns).find((p) => p.meta?.name === names.get(id));

  return async (deviceId) => {
    const { markSyncedLocally } = await import('./stores/deviceLibraryStore');
    const problems: string[] = [];
    let sent = 0;
    for (const { id } of presets.patterns) {
      const p = byId(id);
      if (!p) continue;
      try {
        await sendSinglePatternToDevice(deviceId, p);
        markSyncedLocally([deviceId], p);
        sent++;
      } catch (e) {
        console.warn('[WLED migration] preset:', e);
        problems.push(`${sent} of the ${presets.patterns.length} presets fit on the device; the rest are in My Patterns.`);
        break; // full, or gone: the others won't do better
      }
    }
    const { connectedDevices } = await import('./stores/deviceStore');
    if (bootPreset === undefined || get(connectedDevices).size !== 1) return problems;
    const playlist = presets.playlists.find((l) => l.id === bootPreset);
    const cycle = await import('./stores/cycleStore');
    if (playlist) {
      cycle.cycleSeconds.set(playlist.seconds);
      cycle.cycleCrossfadeSeconds.set(Math.min(playlist.fade, playlist.seconds));
      cycle.cycleEnabled.set(true);
      await cycle.applyCycle();
    } else {
      const p = byId(bootPreset);
      if (p) {
        await cycle.exitCycle();
        await (await import('./flowStore')).selectPattern(p);
      }
    }
    return problems;
  };
}

/** Presets on their own, for a device already set up: sized to its first strip. */
export function wledPresetsForStrip(text: unknown, strip: { width?: number | null; height?: number | null; numLeds?: number | null; gamma?: number } | undefined, files: WledFiles = {}): WledPresets {
  const matrix = strip?.width && strip.height && strip.height > 1;
  return wledPresetsToChromaBay(text, {
    ...(matrix ? { width: strip.width!, height: strip.height! } : { total: strip?.numLeds ?? undefined }),
    gamma: strip?.gamma, palettes: files.palettes,
  });
}
