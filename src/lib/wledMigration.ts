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
// usermod's microphone, on/off times, network streaming and WiFi network. Presets are left behind on purpose:
// what the light shows starts fresh.
import {
  getDeviceInfo, readWledFile, readWledFileInParts, keepWledWifi, retireWledFiles, setLedConfiguration, setDeviceName,
  setButtonPin, writeButtons, BUTTONS_FEAT, writeDeviceSettings, writePowerSettings, uploadStripLayout, writeAudioSettings,
  WLED_FILES, WLED_MORE_FILES, WLED_IMPORT_FEAT, WLED_FULL_IMPORT_FEAT, NETWORK_OUTPUT_FEAT, type DeviceInfo,
} from './ble';
import { defaultActions, GAP_DEFAULT } from './buttons';
import {
  wledConfigToChromaBay, describeWledImport, hasWledTimers, loadSavedWledFiles, clearSavedWledImport, withoutNetworkStrips,
  type WledFiles, type WledImport,
} from './wledImport';

/** A name ChromaBay gives a device on first boot ("ChromaBay_1B44"), i.e. nobody has named it. */
export const isFactoryName = (name: string | undefined): boolean => !!name && /^ChromaBay_[0-9A-Fa-f]{4}$/.test(name);
const SAVED_IMPORT_MAX_AGE_MS = 6 * 60 * 60 * 1000;

const attempted = new Set<string>();

export interface WledMigrationResult {
  summary: string;
  warnings: string[];
  source: 'device' | 'saved';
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
    if (source === 'device') await retireWledFiles(deviceId).catch(() => {});
    if (saved) clearSavedWledImport();
    return {
      summary: describeWledImport(imp) + (wifi ? `, WiFi “${imp.ssid}” (Bluetooth stays on until you switch)` : ''),
      warnings, source,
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
  // Only to tell what the timers do (it can be long, over Bluetooth).
  if (hasWledTimers(cfg)) { const presets = await read(WLED_MORE_FILES.PRESETS); if (presets) out.presets = presets; }
  return out;
}

export interface ApplyWledOptions {
  rename: boolean;
  info?: DeviceInfo | null;
  /** The LED config, name and (firmware with only one button) its pin are already written (the Import panel does that). */
  configDone?: boolean;
  /** Take away custom layouts of strips that no longer need one. */
  clearLayouts?: boolean;
  onLayout?: (strip: number, layout: { width: number; height: number; map: number[] } | null) => void;
}

/** Write an import to a device. Returns what couldn't be written. */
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
  const manyButtons = (info?.feat ?? 1) >= BUTTONS_FEAT;
  if (!opts.configDone) {
    if (!imp.config.strips.length) throw new Error('nothing this firmware can drive');
    await setLedConfiguration(deviceId, imp.config);
    if (opts.rename && imp.name) await attempt('name', () => setDeviceName(deviceId, imp.name!.slice(0, 31)));
    if (!manyButtons && imp.buttonPin !== undefined && imp.buttonPin >= 0 && imp.buttonPin <= 48) {
      await attempt('button pin', () => setButtonPin(deviceId, imp.buttonPin!));
    }
  }
  const pins = [...new Set(imp.buttonPins ?? [])].filter((p) => p >= 0 && p <= 48);
  if (manyButtons && pins.length) {
    await attempt('buttons', async () => {
      const r = await writeButtons(deviceId, { gap: GAP_DEFAULT, buttons: pins.map((pin, i) => ({ pin, act: defaultActions(i) })) });
      if (r.note) failed.push(`One of WLED's buttons was left out: ${r.note}.`);
    });
  } else if (pins.length > 1) {
    failed.push(`This firmware takes one button; update it to use the one${pins.length > 2 ? 's' : ''} on GPIO ${pins.slice(1).join(', ')} too.`);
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
