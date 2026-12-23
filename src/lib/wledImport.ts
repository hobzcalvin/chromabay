// Read a WLED configuration (its cfg.json: "Config → Security & Updates → Backup configuration",
// or GET http://<device>/json/cfg) and turn it into ChromaBay LED settings, so moving a light
// from WLED to ChromaBay keeps its outputs (count, pins, chipset, color order), how they are
// arranged (matrix panels, gaps, ledmap.json), gamma, brightness, current limit, on/off timers
// and its presets (wledPresets.ts). Pure: no I/O here, the callers fetch or read the files.
//
// How the outputs are arranged: WLED joins all outputs end to end into one strip, or one matrix,
// and draws on that. ChromaBay draws each strip on a canvas of its own, but strips with the same
// canvas size show the same picture. So several outputs, or panels, become strips that each have a
// custom layout of the WHOLE canvas with only their own LEDs in it: the same picture as in WLED.
import type { LedConfiguration, LedStripConfig, AudioSettings, DeviceSettingsPatch } from './ble';
import { LedChipsets, ColorOrders } from './ble';
import { xyToIndex } from './stripGrid';
import { isWledPresets, wledPresetsToChromaBay, wledPresetWarnings, type WledPresets } from './wledPresets';

export interface WledLayout { width: number; height: number; map: number[] }

/** WLED's files, as text or parsed. Everything but cfg.json is optional. */
export interface WledFiles {
  ledmap?: unknown;
  /** 2d-gaps.json: cells of the matrix with no LED (-1) or an unused one (0). */
  gaps?: unknown;
  presets?: unknown;
  /** palette0.json, palette1.json... by number. */
  palettes?: unknown[];
}

export interface WledImport {
  /** WLED's device name (id.name), if any — offered as the ChromaBay device name. */
  name?: string;
  config: LedConfiguration;
  /** WLED's first button's GPIO, if it had one configured. */
  buttonPin?: number;
  /** WLED's relay GPIO (hw.relay.pin) and whether it was inverted (hw.relay.rev), if set. */
  relay?: { pin: number; inverted: boolean };
  /** Custom layouts, for the strips (by index in config.strips) that aren't a plain grid. */
  layouts: { strip: number; layout: WledLayout }[];
  /** The size of WLED's whole picture. */
  canvas: { width: number; height: number };
  /** WLED's current limiter: total mA, and one LED at full white. */
  power?: { maxma: number; ledma: number };
  /** Daily on/off schedule and network streaming, as device settings. */
  settings?: DeviceSettingsPatch;
  /** presets.json as patterns, when it came with the config. */
  presets?: WledPresets;
  /** What WLED showed at power-on (def.ps): a preset or a playlist number. */
  bootPreset?: number;
  /** The WiFi network WLED was on. (WLED never gives out the password.) */
  ssid?: string;
  /** WLED's AudioReactive usermod settings (mic type, pins, gain...), when it had them. */
  audio?: AudioSettings;
  /** Things that didn't carry over, in words a person can act on. */
  warnings: string[];
}

/**
 * WLED's ledmap.json → a ChromaBay strip layout. Same shape: `map[cell] = LED index` in
 * row-major order, -1 for an empty cell, with optional width/height (a 1D ledmap has neither;
 * then the strip's own width/height, or a single row). Returns null for anything else.
 */
export function wledLedmapToLayout(input: unknown, fallback?: { width: number; height: number }): WledLayout | null {
  let j: any = input;
  if (typeof input === 'string') { try { j = JSON.parse(input); } catch { return null; } }
  const map: unknown = j?.map;
  if (!Array.isArray(map) || !map.length || !map.every((v) => typeof v === 'number' && Number.isInteger(v))) return null;
  let width = num(j?.width), height = num(j?.height);
  if (!(width && height) && fallback && fallback.width * fallback.height === map.length) ({ width, height } = fallback);
  if (!(width && height)) { width = map.length; height = 1; }
  if (width * height !== map.length) return null;
  return { width, height, map: map as number[] };
}

// WLED bus types (wled00/const.h) → ChromaBay chipsets.
const WLED_TYPES: Record<number, { chipset: number; name: string }> = {
  22: { chipset: LedChipsets.WS2812_RGB, name: 'WS281x' },
  24: { chipset: LedChipsets.WS2811_400KHZ, name: 'WS2811 400 kHz' },
  25: { chipset: LedChipsets.TM1829_RGB, name: 'TM1829' },
  26: { chipset: LedChipsets.UCS8903_RGB, name: 'UCS8903' },
  27: { chipset: LedChipsets.APA106_RGB, name: 'APA106' },
  28: { chipset: LedChipsets.FW1906_RGBCW, name: 'FW1906' },
  29: { chipset: LedChipsets.UCS8904_RGBW, name: 'UCS8904' },
  30: { chipset: LedChipsets.SK6812_RGBW, name: 'SK6812 RGBW' },
  31: { chipset: LedChipsets.TM1814_RGBW, name: 'TM1814' },
  32: { chipset: LedChipsets.WS2805_RGBCW, name: 'WS2805' },
  33: { chipset: LedChipsets.TM1914_RGB, name: 'TM1914' },
  34: { chipset: LedChipsets.SM16825_RGBCW, name: 'SM16825' },
  51: { chipset: LedChipsets.APA102_SPI, name: 'APA102' },
};
const WLED_TYPE_NAMES: Record<number, string> = {
  18: 'WS2812 single-channel', 19: 'WS2812 1-channel x3', 20: 'WS2812 CCT x3', 21: 'WS2812 WWA',
  23: 'GS8608', 50: 'WS2801', 52: 'LPD8806', 53: 'P9813', 54: 'LPD6803',
  41: 'PWM white', 42: 'PWM CCT', 43: 'PWM RGB', 44: 'PWM RGBW', 45: 'PWM RGB+CCT',
  88: 'DDP RGBW output', 89: 'Art-Net RGBW output',
};
// Outputs that send to another device: their "pins" are its IP address.
const WLED_NET_TYPES: Record<number, { chipset: number; firstUniverse: number }> = {
  80: { chipset: LedChipsets.NET_DDP, firstUniverse: 0 },
  81: { chipset: LedChipsets.NET_SACN, firstUniverse: 1 },
  82: { chipset: LedChipsets.NET_ARTNET, firstUniverse: 0 },
};
// Types with a white channel.
const WHITE_TYPES = new Set([28, 29, 30, 31, 32, 34]);

// WLED color orders (low nibble of `order`) → ChromaBay's.
const WLED_ORDERS: Record<number, number> = {
  0: ColorOrders.GRB, 1: ColorOrders.RGB, 2: ColorOrders.BRG,
  3: ColorOrders.RBG, 4: ColorOrders.BGR, 5: ColorOrders.GBR,
};

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

const parsed = (v: unknown): any => {
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return undefined; }
};

// The biggest layout one upload can carry (uploadStripLayout: 16 KB, 2 bytes a cell).
const MAX_LAYOUT_CELLS = 8188;

/** WLED's setUpMatrix: matrix panels → the LED number (along all outputs) in every cell, -1 = none. */
export function wledPanelsToMap(panels: any[], gapsFile?: unknown): WledLayout | null {
  const ps = panels.map((p) => ({ w: num(p?.w) ?? 0, h: num(p?.h) ?? 0, x: num(p?.x) ?? 0, y: num(p?.y) ?? 0, b: !!p?.b, r: !!p?.r, v: !!p?.v, s: !!p?.s }))
    .filter((p) => p.w > 0 && p.h > 0 && p.x >= 0 && p.y >= 0);
  const width = Math.max(0, ...ps.map((p) => p.x + p.w)), height = Math.max(0, ...ps.map((p) => p.y + p.h));
  // WLED's own limits; outside them it falls back to a plain strip too.
  if (width <= 1 || height <= 1 || width > 255 || height > 255) return null;
  const map: number[] = new Array(width * height).fill(-1);
  const g = parsed(gapsFile);
  const gaps: number[] | null = Array.isArray(g) && g.length >= map.length ? g : null;
  let led = 0;
  for (const p of ps) {
    const h = p.v ? p.h : p.w, v = p.v ? p.w : p.h;
    for (let j = 0; j < v; j++) for (let i = 0; i < h; i++) {
      const y = (p.v ? p.r : p.b) ? v - j - 1 : j;
      let x = (p.v ? p.b : p.r) ? h - i - 1 : i;
      if (p.s && j % 2) x = h - x - 1;
      const cell = (p.y + (p.v ? x : y)) * width + p.x + (p.v ? y : x);
      const gap = gaps ? gaps[cell] : 1;
      if (gap > 0) map[cell] = led;
      if (gap >= 0) led++; // 0 = there is an LED, but it stays dark
    }
  }
  return { width, height, map };
}

/** Parse WLED's cfg.json (as text or an object), with the other files that go with it. Throws if it isn't a cfg.json. */
export function wledConfigToChromaBay(input: unknown, files: WledFiles = {}): WledImport {
  let cfg: any = input;
  if (typeof input === 'string') {
    try { cfg = JSON.parse(input); } catch { throw new Error("That file isn't JSON. Use WLED's cfg.json (Config → Security & Updates → Backup configuration)."); }
  }
  const led = cfg?.hw?.led;
  const ins: any[] | undefined = led?.ins;
  if (!cfg || typeof cfg !== 'object' || !Array.isArray(ins)) {
    throw new Error("That doesn't look like a WLED configuration (no hw.led.ins). Use WLED's cfg.json, not a presets file.");
  }
  const warnings: string[] = [];
  const strips: LedStripConfig[] = [];
  // Where each strip's LEDs sit in WLED's one long row of LEDs.
  const spans: { start: number; len: number; skip: number; rev: boolean; label: string }[] = [];

  // Gamma: WLED corrects colors with gc.col (2.8 by default) when gamma correction is on.
  const gcol = num(cfg?.light?.gc?.col);
  const gamma = gcol && gcol > 1 ? Math.min(3, Math.round(gcol * 10) / 10) : 1.0;
  const globalWhite = num(led.rgbwm);
  const orderOverrides: any[] = Array.isArray(cfg?.hw?.com) ? cfg.hw.com : [];

  let nextStart = 0;
  ins.forEach((b, i) => {
    const type = num(b?.type) ?? 22;
    const t = WLED_TYPES[type];
    const net = WLED_NET_TYPES[type];
    const label = `WLED output ${i + 1}`;
    const len = num(b?.len) ?? 0;
    const start = num(b?.start) ?? nextStart;
    nextStart = start + len;
    if (!t && !net) {
      warnings.push(`${label} is ${WLED_TYPE_NAMES[type] ?? `type ${type}`}, which ChromaBay doesn't drive; skipped.`);
      return;
    }
    const pins: number[] = Array.isArray(b?.pin) ? b.pin.filter((p: unknown) => typeof p === 'number') : [];
    const text = typeof b?.text === 'string' ? b.text.trim() : '';
    const host = net ? text || (pins.length >= 4 && pins[0] > 0 ? pins.slice(0, 4).join('.') : '') : '';
    if (net && !host) { warnings.push(`${label} has no address; skipped.`); return; }
    if ((!net && !pins.length) || len < 1) {
      warnings.push(`${label} has no pin or LED count; skipped.`);
      return;
    }
    const skip = net ? 0 : Math.max(0, num(b?.skip) ?? 0);
    let order = num(b?.order) ?? 0;
    for (const o of orderOverrides) {
      const from = num(o?.start) ?? 0, n = num(o?.len) ?? 0;
      if (!n || from + n <= start || from >= start + len) continue;
      if (from <= start && from + n >= start + len) order = (order & 0xf0) | ((num(o.order) ?? order) & 0x0f);
      else warnings.push(`${label} had another color order for LEDs ${from}–${from + n - 1}; ChromaBay uses one order per strip.`);
    }
    if (!net && order >> 4 && WHITE_TYPES.has(type)) warnings.push(`${label} swapped its white channel with a color, which ChromaBay can't do; check its colors.`);
    const spiKhz = type === 51 ? num(b?.freq) : undefined;
    // WLED's auto-white: 1 brighter, 2 accurate, 3 dual, 4 max. The global setting wins (255 = none).
    const aw = globalWhite !== undefined && globalWhite < 5 ? globalWhite : num(b?.rgbwm);
    const autoWhite = WHITE_TYPES.has(type) ? ({ 1: 2, 2: 1, 3: 1, 4: 3 } as Record<number, number>)[aw ?? 0] : undefined;
    strips.push({
      chipset: net ? net.chipset : t.chipset,
      pin: net ? 0 : pins[0],
      clockPin: !net && t.chipset === LedChipsets.APA102_SPI ? (pins[1] ?? 0) : 0,
      ...(spiKhz ? { spiKhz } : {}),
      numLeds: len + skip,
      colorOrder: net ? ColorOrders.RGB : WLED_ORDERS[order & 0x0f] ?? ColorOrders.GRB,
      rmtChannel: 0,
      width: len + skip,
      height: 1,
      orientation: b?.rev ? 0x04 : 0, // reversed → flipped horizontally
      // The receiver applies its own gamma to pixels sent over the network.
      gamma: net ? 1.0 : gamma,
      whitePoint: '#ffffff',
      dither: !net,
      ...(autoWhite !== undefined ? { autoWhite } : {}),
      ...(net ? { host, netPort: 0, netOffset: net.firstUniverse } : {}),
    });
    spans.push({ start, len, skip, rev: !!b?.rev, label });
  });
  if (!strips.length) throw new Error(`No LED outputs ChromaBay can drive in that configuration.${warnings.length ? ' ' + warnings.join(' ') : ''}`);
  if (strips.some((s) => s.host)) warnings.push('Outputs to other devices on the network only run while ChromaBay is in WiFi mode.');

  // ---- WLED's one picture: which LED is in each cell ----
  const panels: any[] = Array.isArray(led.matrix?.panels) ? led.matrix.panels : [];
  const grid = panels.length ? wledPanelsToMap(panels, files.gaps) : null;
  const first = Math.min(...spans.map((s) => s.start)), end = Math.max(...spans.map((s) => s.start + s.len));
  let whole: WledLayout | null = grid;
  let fromLedmap = false;
  if (files.ledmap !== undefined && files.ledmap !== null) {
    const l = wledLedmapToLayout(files.ledmap, grid ?? undefined);
    if (l) { whole = l; fromLedmap = true; }
    else warnings.push("WLED's ledmap.json couldn't be read, so it was left out.");
  }
  if (grid && !fromLedmap) {
    const used = grid.map.reduce((n, v) => (v >= end ? n : Math.max(n, v + 1)), 0);
    if (used < end) warnings.push(`WLED's ${grid.width}×${grid.height} matrix uses ${used} of its ${end} LEDs; the rest stay dark.`);
    else if (grid.map.some((v) => v >= end)) warnings.push(`WLED's ${grid.width}×${grid.height} matrix is bigger than its ${end} LEDs; the last cells are empty.`);
  }
  // "Make a segment for each output" (light.aseg): then WLED showed the effect once per output,
  // like ChromaBay does by itself. Presets say which LEDs they cover, so they need the whole.
  const apart = !!cfg?.light?.aseg && !files.presets;
  if (!whole && strips.length > 1 && !apart) {
    whole = { width: end - first, height: 1, map: Array.from({ length: end - first }, (_, i) => first + i) };
  }
  const canvas = whole ? { width: whole.width, height: whole.height } : { width: end - first, height: 1 };

  const layouts: WledImport['layouts'] = [];
  spans.forEach((sp, i) => {
    const s = strips[i], n = s.numLeds ?? 0;
    const at = (k: number) => (sp.rev ? sp.len - 1 - k : k) + sp.skip;
    let lay: WledLayout | null = null;
    if (whole) {
      const map = whole.map.map((v) => (v >= sp.start && v < sp.start + sp.len ? at(v - sp.start) : -1));
      const o = fromLedmap ? null : plainGrid(whole.width, whole.height, map, n);
      if (o !== null) { s.width = whole.width; s.height = whole.height; s.orientation = o; return; }
      lay = { width: whole.width, height: whole.height, map };
    } else if (sp.skip) {
      lay = { width: sp.len, height: 1, map: Array.from({ length: sp.len }, (_, k) => at(k)) };
    }
    if (!lay) return;
    if (lay.map.length > MAX_LAYOUT_CELLS) warnings.push(`${sp.label}: a ${lay.width}×${lay.height} layout is too big for ChromaBay; set the strip up on the LEDs tab.`);
    else layouts.push({ strip: i, layout: lay });
  });

  const bri = num(cfg?.def?.bri);
  const scale = (num(cfg?.light?.['scale-bri']) || 100) / 100;
  const buttons: any[] = (Array.isArray(cfg?.hw?.btn?.ins) ? cfg.hw.btn.ins : []).filter((x: any) => num(x?.type) && Array.isArray(x?.pin) && x.pin[0] >= 0);
  const push = buttons.find((x) => x.type === 2); // to ground when pressed, like ChromaBay's
  const others = buttons.filter((x) => x !== push);
  if (others.length) warnings.push(`ChromaBay has one push button; WLED's other input${others.length > 1 ? 's' : ''} on GPIO ${others.map((x) => x.pin[0]).join(', ')} ${others.length > 1 ? "aren't" : "isn't"} used.`);
  const rlyPin = num(cfg?.hw?.relay?.pin);
  const name = typeof cfg?.id?.name === 'string' && cfg.id.name.trim() ? cfg.id.name.trim() : undefined;
  const audio = wledAudioToChromaBay(cfg, warnings);

  let presets: WledPresets | undefined;
  if (files.presets !== undefined && files.presets !== null) {
    try {
      presets = wledPresetsToChromaBay(files.presets, {
        ...(canvas.height > 1 ? canvas : { total: canvas.width }), gamma, palettes: files.palettes?.map(parsed),
      });
      warnings.push(...wledPresetWarnings(presets));
    } catch { warnings.push("WLED's presets.json couldn't be read, so its presets were left out."); }
  }
  const settings: DeviceSettingsPatch = { ...wledScheduleToChromaBay(cfg, parsed(files.presets), presets, warnings), ...wledRealtimeToChromaBay(cfg, strips.length === 1) };
  const missing = wledFeaturesLeftBehind(cfg);
  if (missing.length) warnings.push(`Not carried over: ${missing.join(', ')}.`);
  const ssid = cfg?.nw?.ins?.[0]?.ssid;
  const level = (b: number) => Math.max(1, Math.min(255, Math.round(b * scale)));
  const globalBrightness = presets?.patterns.length && presets.brightness ? level(presets.brightness) : bri !== undefined ? level(bri) : 128;
  return {
    name,
    audio,
    config: { globalBrightness, strips },
    buttonPin: push ? push.pin[0] : undefined,
    relay: rlyPin !== undefined && rlyPin >= 0 ? { pin: rlyPin, inverted: !!cfg?.hw?.relay?.rev } : undefined,
    layouts,
    canvas,
    power: wledPowerLimit(led),
    settings: Object.keys(settings).length ? settings : undefined,
    presets,
    bootPreset: num(cfg?.def?.ps) || undefined,
    ssid: typeof ssid === 'string' && ssid && ssid !== 'Your_Network' ? ssid : undefined,
    warnings,
  };
}

/** The orientation byte that gives this map without a custom layout, or null if none does. */
function plainGrid(width: number, height: number, map: number[], numLeds: number): number | null {
  if (height === 1 && width !== numLeds) return null; // a row the strip only fills in part: spell it out
  // No turn, then serpentine, then flipped, and only then the quarter turns.
  for (const o of [0x0, 0x8, 0x4, 0xc, 0x2, 0xa, 0x6, 0xe, 0x1, 0x9, 0x5, 0xd, 0x3, 0xb, 0x7, 0xf]) {
    let same = true;
    for (let c = 0; same && c < map.length; c++) {
      const v = xyToIndex(c % width, Math.floor(c / width), width, height, o, numLeds);
      same = (v < numLeds ? v : -1) === map[c];
    }
    if (same) return o;
  }
  return null;
}

/** WLED's "Automatic Brightness Limiter": one limit, or one per output (then their sum). */
function wledPowerLimit(led: any): { maxma: number; ledma: number } | undefined {
  const ins: any[] = led.ins.filter((b: any) => !(num(b?.type)! >= 41 && num(b?.type)! <= 45) && !(num(b?.type)! >= 80));
  const total = num(led.maxpwr) || ins.reduce((n, b) => n + (num(b?.maxpwr) ?? 0), 0);
  // 255 stands for WS2815's 12 mA per color channel. 0 = this output isn't limited.
  const per = ins.map((b) => num(b?.ledma) ?? num(led.ledma) ?? 55).map((v) => (v === 255 ? 36 : v));
  const ledma = Math.max(0, ...per);
  if (!total || !ledma) return undefined;
  return { maxma: Math.min(60000, Math.round(total)), ledma: Math.min(254, Math.round(ledma)) };
}

/** Realtime input (Sync Interfaces → Realtime): E1.31/Art-Net on one port, DDP always. */
function wledRealtimeToChromaBay(cfg: any, oneStrip: boolean): DeviceSettingsPatch {
  const live = cfg?.if?.live;
  if (!live || typeof live !== 'object' || live.en === false) return {};
  const dmx = live.dmx ?? {};
  // DMX modes 4..6 send every pixel; the others drive effects from a few channels.
  const perPixel = [4, 5, 6].includes(num(dmx.mode) ?? 4);
  const port = num(live.port) ?? 5568;
  const timeout = num(live.timeout);
  return {
    rtproto: 4 | (perPixel ? (port === 6454 ? 1 : port === 5568 ? 2 : 0) : 0),
    ...(perPixel && num(dmx.uni) !== undefined ? { rtuni: num(dmx.uni) } : {}),
    ...(timeout && timeout > 0 ? { rtto: Math.max(1, Math.round(timeout / 10)) } : {}),
    // With several strips the stream fills each layout in turn, not one shared picture: then the
    // plain LED order is the one that matches WLED's.
    rtlayout: live.rlm !== false && oneStrip,
  };
}

const minuteOfDay = (t: any) => (num(t.hour) ?? 0) * 60 + (num(t.min) ?? 0);
const allYear = (t: any) => (num(t.start?.mon) ?? 1) === 1 && (num(t.start?.day) ?? 1) === 1 && (num(t.end?.mon) ?? 12) === 12 && (num(t.end?.day) ?? 31) === 31;

/**
 * WLED's timers each run a preset at a time of day; ChromaBay turns on once and off once. So one
 * timer whose preset turns the light on and one whose preset turns it off become the schedule.
 */
function wledScheduleToChromaBay(cfg: any, presetsFile: any, presets: WledPresets | undefined, warnings: string[]): DeviceSettingsPatch {
  const timers: any[] = (Array.isArray(cfg?.timers?.ins) ? cfg.timers.ins : [])
    .filter((t: any) => t && (t.en === 1 || t.en === true) && num(t.macro) && (num(t.dow) ?? 127) & 127);
  if (!timers.length) return {};
  if (!presets) { warnings.push('WLED had timers; set the on/off times under Schedule (without its presets.json there is no telling which is which).'); return {}; }
  const turns = (id: number): 'on' | 'off' | undefined => {
    if (presets.off.includes(id)) return 'off';
    if (presets.patterns.some((p) => p.id === id) || presets.playlists.some((p) => p.id === id) || presetsFile?.[id]?.on === true) return 'on';
    return undefined;
  };
  const daily = timers.filter((t) => (num(t.hour) ?? 0) < 24 && allYear(t));
  const on = daily.filter((t) => turns(t.macro) === 'on'), off = daily.filter((t) => turns(t.macro) === 'off');
  if (!on.length || !off.length) {
    warnings.push("WLED's timers don't amount to one time on and one time off a day, so the schedule wasn't set.");
    return {};
  }
  const a = on[0], b = off[0];
  if (timers.length > 2) warnings.push('ChromaBay turns on once and off once a day; WLED had more timers than that.');
  const dow = (num(a.dow) ?? 127) & 127; // bit 0 = Monday; ChromaBay's bit 0 = Sunday
  return {
    sen: true, son: minuteOfDay(a), sof: minuteOfDay(b), sdw: ((dow >> 6) & 1) | ((dow << 1) & 0x7e),
    tz: -new Date().getTimezoneOffset(),
  };
}

/** Things that were in use in WLED and have no counterpart in ChromaBay. */
function wledFeaturesLeftBehind(cfg: any): string[] {
  const out: string[] = [];
  const i = cfg?.if ?? {};
  if (i.mqtt?.en) out.push('MQTT');
  if (i.hue?.en) out.push('Philips Hue sync');
  if (i.va?.alexa) out.push('Alexa');
  if (i.sync?.send?.en) out.push('WLED sync (between ChromaBay devices, use Play together)');
  if (num(cfg?.hw?.ir?.type) && num(cfg?.hw?.ir?.pin) !== undefined && cfg.hw.ir.pin >= 0) out.push('the infrared remote');
  if (cfg?.nw?.linked_remote?.length) out.push('the ESP-NOW remote');
  for (const [k, v] of Object.entries<any>(cfg?.um ?? {})) {
    if (k !== 'AudioReactive' && v && typeof v === 'object' && (v.enabled === true || v.Enabled === true)) out.push(`the ${k} usermod`);
  }
  return out;
}

/**
 * WLED's AudioReactive usermod config (cfg.json "um" → "AudioReactive") → ChromaBay's audio
 * settings, which use the same numbers on purpose. Undefined when WLED had no audio config.
 */
export function wledAudioToChromaBay(cfg: any, warnings: string[] = []): AudioSettings | undefined {
  const ar = cfg?.um?.AudioReactive;
  if (!ar || typeof ar !== 'object') return undefined;
  const dm = ar.digitalmic ?? {};
  const pins: unknown[] = Array.isArray(dm.pin) ? dm.pin : [];
  const pin = (i: number) => { const v = num(pins[i]); return v !== undefined && v >= 0 && v <= 48 ? v : -1; };
  const type = num(dm.type) ?? 1;
  const c = ar.config ?? {}, d = ar.dynamics ?? {}, f = ar.frequency ?? {};
  const clamp = (v: number | undefined, lo: number, hi: number, def: number) =>
    v === undefined ? def : Math.max(lo, Math.min(hi, Math.round(v)));
  const enabled = ar.enabled === true || ar.enabled === 1;
  if (enabled && (type === 0 || type === 2 || type === 6)) {
    const what = type === 0 ? 'an analog microphone' : type === 2 ? 'an ES7243 codec' : 'an ES8388 codec';
    warnings.push(`WLED's audio input used ${what}, which ChromaBay can't drive yet; the settings are kept but the mic stays off.`);
  }
  if (num(ar.sync?.mode)) warnings.push("WLED's audio sync over the network isn't carried over; the device listens to its own mic.");
  return {
    en: enabled ? 1 : 0,
    type,
    sd: pin(0), ws: pin(1), sck: pin(2), mclk: pin(3),
    sq: clamp(num(c.squelch), 0, 255, 10),
    gain: clamp(num(c.gain), 1, 255, 60),
    agc: clamp(num(c.AGC), 0, 3, 0),
    lim: d.limiter === false || d.limiter === 0 ? 0 : 1,
    rise: clamp(num(d.rise), 0, 5000, 80),
    fall: clamp(num(d.fall), 0, 10000, 1400),
    scale: clamp(num(f.scale), 0, 3, 3),
  };
}

/** One line describing what an import contains, for a confirmation prompt. */
export function describeWledImport(w: WledImport): string {
  const shape = (s: LedStripConfig) => (s.height && s.height > 1 ? `${s.width}×${s.height}` : `${s.numLeds} LEDs`);
  const where = (s: LedStripConfig) => (s.host ? `sent to ${s.host}` : `on GPIO ${s.pin}`);
  const { width, height } = w.canvas;
  const leds = height > 1 && w.layouts.length
    ? `${width}×${height} ${w.config.strips.map(where).join(' + ').replace(/ \+ on /g, ' + ')}`
    : w.config.strips.map((s) => `${shape(s)} ${where(s)}`).join(', ');
  const n = w.presets?.patterns.length ?? 0;
  return `${w.name ? `“${w.name}”: ` : ''}${[
    leds, `brightness ${w.config.globalBrightness}`,
    w.layouts.length ? 'custom layout' : '',
    w.audio?.en ? `${w.audio.type === 5 ? 'PDM' : 'I2S'} mic on GPIO ${w.audio.sd}` : '',
    w.power ? `limited to ${w.power.maxma} mA` : '',
    w.settings?.sen ? `on at ${clock(w.settings.son!)} and off at ${clock(w.settings.sof!)}` : '',
    n ? `${n} preset${n > 1 ? 's' : ''} as patterns` : '',
  ].filter(Boolean).join(', ')}`;
}
const clock = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;

/** The import without its network strips, for firmware that has none. */
export function withoutNetworkStrips(w: WledImport): WledImport {
  if (!w.config.strips.some((s) => s.host)) return w;
  const keep = w.config.strips.map((s, i) => (s.host ? -1 : i)).filter((i) => i >= 0);
  return {
    ...w,
    config: { ...w.config, strips: keep.map((i) => w.config.strips[i]) },
    layouts: w.layouts.filter((l) => keep.includes(l.strip)).map((l) => ({ ...l, strip: keep.indexOf(l.strip) })),
  };
}

/** Sort files picked or fetched by what is in them. Null when there is nothing of WLED's. */
export function sortWledFiles(texts: { name: string; text: string }[]): { cfg?: string; files: WledFiles; unknown: string[] } {
  const files: WledFiles = {}, unknown: string[] = [];
  let cfg: string | undefined;
  for (const { name, text } of texts) {
    const j = parsed(text);
    const pal = /palette(\d+)/i.exec(name);
    if (j?.hw?.led) cfg = text;
    else if (Array.isArray(j?.map)) files.ledmap = text;
    else if (Array.isArray(j?.palette) && pal) (files.palettes ??= [])[+pal[1]] = j;
    else if (Array.isArray(j) && j.every((v) => typeof v === 'number')) files.gaps = text;
    else if (isWledPresets(j)) files.presets = text;
    else unknown.push(name);
  }
  return { cfg, files, unknown };
}

// WLED's files fetched just before converting a device, kept so the settings can be offered
// once the board is running ChromaBay (in case the conversion wipes WLED's own copies).
const SAVED_KEY = 'chromabay.wledImport';
export function saveWledImport(cfg: unknown, files: WledFiles = {}): void {
  try { localStorage.setItem(SAVED_KEY, JSON.stringify({ cfg, files, savedAt: Date.now() })); } catch { /* storage unavailable */ }
}
export function loadSavedWledFiles(): { cfg: unknown; files: WledFiles; savedAt: number } | null {
  try {
    const raw = localStorage.getItem(SAVED_KEY);
    if (!raw) return null;
    const { cfg, files, ledmap, savedAt } = JSON.parse(raw); // `ledmap`: as saved by earlier versions
    return { cfg, files: files ?? { ledmap }, savedAt };
  } catch { return null; }
}
export function loadSavedWledImport(): { result: WledImport; savedAt: number } | null {
  const saved = loadSavedWledFiles();
  if (!saved) return null;
  try { return { result: wledConfigToChromaBay(saved.cfg, saved.files), savedAt: saved.savedAt }; } catch { return null; }
}
export function clearSavedWledImport(): void {
  try { localStorage.removeItem(SAVED_KEY); } catch { /* ignore */ }
}
