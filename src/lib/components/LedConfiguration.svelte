<script lang="ts">
  import type { LedConfiguration, LedStripConfig } from '$lib/ble';
  import { LedChipsets, ColorOrders, isFourWireChipset, isSingleCoreChip, uploadStripLayout, getStripLayout, defaultSpiKhz, outputPinProblem, isNetworkChipset, validNetHost, NETWORK_OUTPUT_FEAT, shapeFromTarget, networkSendFps, type TargetShape, type TargetStrip, isUsbMatrixChipset, makeUsbMatrix, usbMatrixNote, USB_MATRIX_FEAT } from '$lib/ble';
  import { isWifiId } from '$lib/transport';
  import NetworkStripTarget from './NetworkStripTarget.svelte';
  import { getRotation, getFlipH, getSerpentine, setRotation, setFlipH, setSerpentine } from '$lib/ble';
  import LayoutPreview from './LayoutPreview.svelte';
  import { saveStart, saveDone, saveFail, showProblem, lastTouched } from '$lib/saveIndicator';
  import AutoLayoutModal from './AutoLayoutModal.svelte';
  import { recordStripLayout, shapeFromConfig, cellMap, stripRotation, applyStripRotation, type StripKind } from '$lib/stores/deviceLayoutStore';
  import { syncLayouts } from '$lib/deviceSync';

  let autoLayoutStrip: number | null = $state(null);

  // Parse a strip's layout JSON for the live preview (null if invalid / empty).
  function parsedLayout(index: number): { width: number; height: number; map: number[] } | null {
    try {
      const p = JSON.parse(layoutJson[index] ?? '');
      if (!Array.isArray(p.map)) return null;
      const strip = settings.ledConfig.strips[index];
      const width = p.width || strip?.width || 0;
      const height = p.height || strip?.height || 0;
      if (!width || !height) return null;
      return { width, height, map: p.map };
    } catch { return null; }
  }

  async function loadCurrentLayout(index: number) {
    layoutMsg[index] = 'Reading…';
    try {
      const r = await getStripLayout(deviceId, index);
      if (r) {
        layoutJson[index] = JSON.stringify({ width: r.width, height: r.height, map: r.map });
        layoutMsg[index] = `Loaded ${r.width}×${r.height} (${r.map.length} cells)`;
      } else {
        layoutMsg[index] = 'No layout on device (grid mapping)';
      }
      onDevice[index] = !!r;
      recordStripLayout(deviceId, index, r);
    } catch (e: any) {
      layoutMsg[index] = 'Error: ' + (e?.message || e);
    }
  }

  // Per-strip arbitrary-layout (WLED ledmap) upload state.
  let layoutJson: Record<number, string> = $state({});
  let layoutMsg: Record<number, string> = $state({});

  async function applyLayout(index: number) {
    try {
      const parsed = JSON.parse(layoutJson[index] ?? '');
      if (!Array.isArray(parsed.map)) throw new Error('JSON needs a "map" array');
      const strip = settings.ledConfig.strips[index];
      const width = parsed.width || strip?.width || 0;
      const height = parsed.height || strip?.height || 0;
      if (!width || !height) throw new Error('Provide width and height');
      // Chunked upload needs firmware feat>=2; older firmware only takes a single ~250-cell
      // write and would silently corrupt a larger map. Refuse with a clear pointer instead.
      const feat = settings.deviceInfo?.feat ?? 0;
      if (feat < 2 && parsed.map.length > 250) {
        throw new Error(`This layout has ${parsed.map.length} cells, but this device's firmware only supports ~250. Update its firmware (Firmware Update above) to use larger layouts.`);
      }
      await uploadStripLayout(deviceId, index, { width, height, map: parsed.map });
      layoutMsg[index] = `Applied ${width}×${height} (${parsed.map.length} cells)`;
      onDevice[index] = true;
      recordStripLayout(deviceId, index, { width, height, map: parsed.map });
    } catch (e: any) {
      layoutMsg[index] = 'Error: ' + (e?.message || e);
    }
  }
  // Save a strip's custom layout as a WLED-style ledmap JSON (the same format Apply takes), so
  // it can be put back later. Uses what's in the editor, else reads it from the device.
  async function downloadLayout(index: number) {
    try {
      let json = parsedLayout(index);
      if (!json) {
        const r = await getStripLayout(deviceId, index);
        if (!r) { layoutMsg[index] = 'No layout on the device to download'; return; }
        json = r;
        layoutJson[index] = JSON.stringify(r);
      }
      const name = (settings.deviceInfo?.name || 'device').replace(/[^\w-]+/g, '-');
      const filename = `ledmap-${name}-strip${index + 1}.json`;
      const text = JSON.stringify({ width: json.width, height: json.height, map: json.map });
      const file = new File([text], filename, { type: 'application/json' });
      // The share sheet works inside the iOS/Android app, where a download link may not.
      if (navigator.canShare?.({ files: [file] })) {
        await navigator.share({ files: [file], title: filename });
      } else {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(file);
        a.download = filename;
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      }
      layoutMsg[index] = `Saved ${filename}`;
    } catch (e: any) {
      if (e?.name !== 'AbortError') layoutMsg[index] = 'Error: ' + (e?.message || e);
    }
  }

  // The ledmap a strip/matrix strip produces from its settings, for the same preview a custom
  // layout gets (null until the size is filled in).
  function configPreview(strip: any): { width: number; height: number; map: number[] } | null {
    if (!strip.numLeds || !strip.width || !strip.height) return null;
    const shape = shapeFromConfig(strip);
    return { width: shape.width, height: shape.height, map: cellMap(shape) };
  }

  async function clearLayout(index: number) {
    try {
      await uploadStripLayout(deviceId, index, null);
      layoutMsg[index] = 'Layout cleared (grid mapping)';
      onDevice[index] = false;
      recordStripLayout(deviceId, index, null);
    } catch (e: any) {
      layoutMsg[index] = 'Error: ' + (e?.message || e);
    }
  }

  // --- Strip shape: a strip (a row of numLeds), a matrix (W×H, wiring options), or a custom
  // layout (a ledmap; the matrix options don't apply). Custom = the device holds a layout for
  // the strip, so we read each strip's layout when the settings open to know which it is.
  let stripMode: Record<number, StripKind> = $state({});
  let onDevice: Record<number, boolean> = $state({}); // a custom layout is saved on the device
  function modeOf(index: number, strip: any): StripKind {
    return stripMode[index] ?? (onDevice[index] ? 'custom' : (strip.height == null || strip.height === 1 || strip.width === 1) ? 'strip' : 'matrix');
  }
  function setMode(index: number, strip: any, mode: StripKind) {
    stripMode[index] = mode;
    const n = strip.numLeds;
    if (mode === 'strip') {
      const alreadyStrip = strip.height === 1 || strip.width === 1;
      applyStripRotation(strip, alreadyStrip ? stripRotation(strip) : 0);
    } else if (mode === 'matrix' && n && (strip.height == null || strip.height === 1 || strip.width === 1)) {
      strip.width = Math.ceil(Math.sqrt(n));
      strip.height = Math.ceil(n / strip.width);
    }
  }
  let layoutsReadFor = '';
  $effect(() => {
    const count = settings.ledConfig?.strips?.length ?? 0;
    const key = `${deviceId}:${count}`;
    if (!layoutSupported || !count || layoutsReadFor === key) return;
    layoutsReadFor = key;
    (async () => {
      // deviceSync reads each strip once per connection (or not at all when the saved copy is
      // current) and records it for previews — the same read Interact uses.
      let r;
      try { r = await syncLayouts(deviceId); }
      catch (e) { console.warn('layout sync failed', e); return; }
      for (let i = 0; i < Math.min(count, r.layouts.length); i++) {
        const l = r.layouts[i];
        if (l === undefined) {
          // Unknown, not "none": leave the remembered layout alone and say so.
          layoutMsg[i] = "Couldn't read this strip's layout from the device. Tap Load current to try again.";
          continue;
        }
        onDevice[i] = !!l;
        if (l && !layoutJson[i]) layoutJson[i] = JSON.stringify({ width: l.width, height: l.height, map: l.map });
      }
    })();
  });

  // ---- Apply as you change --------------------------------------------------------------
  // There's no Save: every edit goes to the device ~700 ms after you stop (the firmware
  // rebuilds the strips live, no reboot, and keeps the config), so you see chipset, pins, counts
  // and layout on the LEDs as you tweak. While something is incomplete or unsafe (a blank count,
  // a pin that can't drive LEDs) nothing is sent and the reason shows instead.
  // Brightness is left out of the comparison: it has its own live slider, which also writes
  // ledConfig.globalBrightness and must not trigger a whole-config write.
  let saving = false;
  let anchor: Element | null = null; // the control the pending change came from (for the badge)
  let baselineCfg: unknown = null;   // the ledConfig object the baseline belongs to
  let lastSent = '';
  let applyTimer: ReturnType<typeof setTimeout> | undefined;
  // What the device reports back (the sending status) isn't an edit, so it isn't compared.
  const REPORTED = new Set(['netStatus', 'netFrames', 'netFps', 'usbStatus', 'usbFps']);
  const snapshot = (cfg: any) => JSON.stringify(cfg?.strips ?? [], (k, v) => (REPORTED.has(k) ? undefined : v));

  function problem(): string | null {
    const chip = settings.deviceInfo?.chip;
    for (const [i, strip] of (settings.ledConfig?.strips ?? []).entries()) {
      const n = `Strip ${i + 1}`;
      if (!strip.numLeds || strip.numLeds < 1) return `${n} needs a LED count.`;
      if (isNetworkChipset(strip.chipset)) {
        if (!validNetHost(strip.host)) return `${n} needs a target: a name like lights.local, or an IP address.`;
        continue;
      }
      if (isUsbMatrixChipset(strip.chipset)) continue;
      if (!Number.isInteger(strip.pin) || strip.pin < 0 || strip.pin > 48) return `${n} needs a data pin (0–48).`;
      const dp = outputPinProblem(chip, strip.pin);
      if (dp) return `${n}: GPIO ${strip.pin} ${dp}.`;
      if (isFourWireChipset(strip.chipset)) {
        if (!Number.isInteger(strip.clockPin) || strip.clockPin < 0 || strip.clockPin > 48) return `${n} needs a clock pin (0–48).`;
        const cp = outputPinProblem(chip, strip.clockPin);
        if (cp) return `${n}: GPIO ${strip.clockPin} ${cp}.`;
      }
    }
    return null;
  }

  $effect(() => {
    const cfg = settings.ledConfig;
    if (!cfg || settings.ledConfigLoading) return;
    const cur = snapshot(cfg);
    if (cfg !== baselineCfg) { baselineCfg = cfg; lastSent = cur; return; } // (re)loaded: not an edit
    if (cur === lastSent) return;
    clearTimeout(applyTimer);
    anchor = lastTouched();
    // A problem is reported once you pause, not on every keystroke of a half-typed value.
    applyTimer = setTimeout(applyNow, 700);
  });
  $effect(() => () => clearTimeout(applyTimer));

  async function applyNow() {
    if (saving) { applyTimer = setTimeout(applyNow, 300); return; }
    const cur = snapshot(settings.ledConfig);
    if (cur === lastSent) return;
    const p = problem();
    if (p) { showProblem(`Not applied: ${p}`, anchor); return; }
    saving = true;
    const tok = saveStart(anchor);
    try {
      await onSaveConfig(deviceId, 'led');
      lastSent = cur;
      saveDone(tok);
      if (pendingLayouts.size) await flushLayouts();
    } catch (e: any) {
      saveFail(tok, 'Couldn’t apply: ' + (e?.message ?? e));
    } finally {
      saving = false;
    }
  }

  // Props. `settings` is the parent's deeply-reactive $state, so binding the strip
  // inputs below mutates it directly and the UI updates in place — no manual refresh
  // callback needed.
  let {
    settings,
    deviceId,
    idPrefix = '', // '' for mobile, 'web-' for web
    layoutSupported = true, // custom-layout upload/download needs the BLE layout chars (no WiFi channel yet)
    onAddStrip,
    onRemoveStrip,
    onSaveConfig
  }: {
    settings: any;
    deviceId: string;
    idPrefix?: string;
    layoutSupported?: boolean;
    onAddStrip: (deviceId: string) => void;
    onRemoveStrip: (deviceId: string, index: number) => void;
    /** Write to the device: everything (name, button pin, LEDs), or only the LED config. */
    onSaveConfig: (deviceId: string, only?: 'led') => void | Promise<void>;
  } = $props();

  // ---- Network strips ---------------------------------------------------------------------
  // A strip whose pixels go over WiFi to another device. It renders like any strip, at its own
  // size: every device lays its strips out in the same coordinate space, so a target the same
  // size as a strip here shows the same picture.
  const canNetwork = $derived((settings.deviceInfo?.feat ?? 0) >= NETWORK_OUTPUT_FEAT);
  // One USB port, so one matrix.
  const canUsbMatrix = $derived((settings.deviceInfo?.feat ?? 0) >= USB_MATRIX_FEAT && settings.deviceInfo?.chip === 'esp32s3');
  const usbMatrixAt = $derived((settings.ledConfig?.strips ?? []).findIndex((s: LedStripConfig) => isUsbMatrixChipset(s.chipset)));
  function pickChipset(strip: LedStripConfig, chipset: number) {
    if (isUsbMatrixChipset(chipset)) makeUsbMatrix(strip);
    else strip.chipset = chipset;
  }
  const onWifi = $derived(isWifiId(deviceId) || (settings.deviceInfo?.mode ?? settings.mode_active) === 'wifi');
  // What the networked strips put on the air, at the rate the device will send them (it holds
  // them to a shared budget: networkSendFps). Assumes ~40 fps when within it.
  const network = $derived.by(() => {
    const px = (settings.ledConfig?.strips ?? []).filter((s: LedStripConfig) => isNetworkChipset(s.chipset))
      .reduce((n: number, s: LedStripConfig) => n + (s.numLeds ?? 0), 0);
    const capped = networkSendFps(px);
    const fps = capped || 40;
    return { px, capped, mbit: (px * 3 * 8 * fps) / 1e6 };
  });

  function addNetworked() {
    if (!settings.ledConfig) return;
    const strip: LedStripConfig = {
      chipset: LedChipsets.NET_DDP,
      pin: 0,
      clockPin: 0,
      numLeds: null,
      colorOrder: ColorOrders.RGB,
      rmtChannel: 0,
      width: null,
      height: null,
      orientation: 0,
      host: '',
      netPort: 0,
      netOffset: 0,
    };
    settings.ledConfig.strips = [...settings.ledConfig.strips, strip];
  }

  // ---- Copy shape from target ----------------------------------------------------------------
  // Layouts are stored per strip index on the device, so they go up only once the config with
  // these strips has been applied (applyNow flushes them). null clears a layout.
  let pendingLayouts = new Map<number, TargetStrip['layout']>();

  function shapeStrip(i: number, from: TargetStrip) {
    const st = settings.ledConfig.strips[i];
    st.numLeds = from.numLeds;
    st.width = from.width;
    st.height = from.height;
    st.orientation = from.orientation;
    delete stripMode[i];
    if (from.layout) pendingLayouts.set(i, from.layout);
    else if (onDevice[i]) pendingLayouts.set(i, null);
  }

  /**
   * Make network strip `index` show what its target would: its size, wiring and custom layout.
   * A ChromaBay with several strips gives each its own canvas, which one strip can't copy, so
   * over DDP each further target strip gets a networked strip of its own at the right start
   * pixel (added at the end, so the other strips keep their places and layouts). Art-Net and
   * sACN universes don't split at strip boundaries: there the target stays one long strip.
   */
  function applyTarget(index: number, t: TargetShape): string {
    const strip = settings.ledConfig.strips[index];
    if (t.strips.length === 1 || strip.chipset !== LedChipsets.NET_DDP) {
      const one = t.strips.length === 1 ? t.strips[0] : { ...shapeFromTarget(t)!, orientation: 0, layout: null };
      shapeStrip(index, one);
      return `Copied: ${one.numLeds} LEDs${one.height > 1 ? `, ${one.width}×${one.height}` : ''}${one.layout ? ', with its custom layout' : ''}.`;
    }
    const base = strip.netOffset ?? 0;
    let offset = base + t.strips[0].numLeds;
    shapeStrip(index, t.strips[0]);
    const added: string[] = [];
    for (const from of t.strips.slice(1)) {
      settings.ledConfig.strips = [...settings.ledConfig.strips, {
        chipset: strip.chipset, pin: 0, clockPin: 0, numLeds: null, colorOrder: ColorOrders.RGB, rmtChannel: 0,
        width: null, height: null, orientation: 0, host: strip.host, netPort: strip.netPort ?? 0, netOffset: offset,
      } as LedStripConfig];
      const i = settings.ledConfig.strips.length - 1;
      shapeStrip(i, from);
      added.push(`Strip ${i + 1} from pixel ${offset}`);
      offset += from.numLeds;
    }
    return `The target has ${t.strips.length} strips, each with its own shape: this strip copies the first, and ${added.join(', ')} copy the rest.`;
  }

  function targetPicked(index: number, t: TargetShape): string {
    const msg = applyTarget(index, t);
    // Same shape as before: no config write is coming to carry the layouts up after it.
    if (pendingLayouts.size && snapshot(settings.ledConfig) === lastSent) flushLayouts();
    return msg;
  }

  async function flushLayouts() {
    const todo = [...pendingLayouts];
    pendingLayouts = new Map();
    for (const [i, layout] of todo) {
      try {
        await uploadStripLayout(deviceId, i, layout);
        onDevice[i] = !!layout;
        layoutJson[i] = layout ? JSON.stringify(layout) : '';
        layoutMsg[i] = layout ? `Copied the target's ${layout.width}×${layout.height} layout` : '';
        recordStripLayout(deviceId, i, layout);
      } catch (e: any) {
        layoutMsg[i] = 'Couldn’t copy the target’s layout: ' + (e?.message ?? e);
      }
    }
  }

  // Build ID with prefix
  function buildId(base: string, stripIndex?: number): string {
    const prefix = idPrefix ? `${idPrefix}-` : '';
    if (stripIndex !== undefined) {
      return `${base}-${prefix}${deviceId}-${stripIndex}`;
    }
    return `${base}-${prefix}${deviceId}`;
  }

  // --- Dimension hand-holding ---
  // numLeds / width / height start blank on a new strip. We keep width*height >= numLeds
  // and as small as possible, auto-filling whichever field the user isn't editing.
  function parseField(raw: string): number | null {
    if (raw === '') return null;
    const n = parseInt(raw, 10);
    return (isNaN(n) || n < 1) ? null : n;
  }

  function onNumLeds(strip: any, raw: string, mode: StripKind = 'matrix') {
    strip.numLeds = parseField(raw);
    const n = strip.numLeds;
    if (n == null) return;
    if (mode === 'strip') { applyStripRotation(strip, stripRotation(strip)); return; }
    const haveWH = strip.width != null && strip.width >= 1 && strip.height != null && strip.height >= 1;
    if (!haveWH) {
      // Nothing set yet: square-ish matrix.
      strip.width = Math.ceil(Math.sqrt(n));
      strip.height = Math.ceil(n / strip.width);
    } else {
      // Keep width, grow/shrink height to just cover numLeds.
      strip.height = Math.ceil(n / strip.width);
      // A single row that's wider than needed → tighten the width to numLeds.
      if (strip.height === 1 && strip.width > n) strip.width = n;
    }
  }

  function onWidth(strip: any, raw: string) {
    strip.width = parseField(raw);
    if (strip.numLeds != null && strip.width != null) {
      strip.height = Math.ceil(strip.numLeds / strip.width);
    }
  }

  function onHeight(strip: any, raw: string) {
    strip.height = parseField(raw);
    if (strip.numLeds != null && strip.height != null) {
      strip.width = Math.ceil(strip.numLeds / strip.height);
    }
  }

  // Per-channel gain a white-balance color picks: the channel byte / 255.
  // `offset` is the hex string index of the channel (R=1, G=3, B=5).
  function gain(whitePoint: string | undefined, offset: number): string {
    const hex = whitePoint ?? '#ffffff';
    return (parseInt(hex.slice(offset, offset + 2), 16) / 255).toFixed(2);
  }

  // ---- 4-wire (APA102 / SK9822) hardware SPI -------------------------------------------------
  // The firmware gives hardware SPI to the first 4-wire strip whose pins can carry it (any two
  // different output pins: the GPIO matrix routes SPI anywhere). Any other 4-wire strip gets a
  // slower software clock. These mirror that so the note is right before the config is saved.
  const SPI_KHZ_CHOICES = [100, 200, 250, 500, 1000, 2000, 4000, 8000, 10000, 15000];
  const fmtKhz = (k: number) => (k >= 1000 ? `${k / 1000} MHz` : `${k} kHz`);
  function spiKhzChoices(strip: LedStripConfig): number[] {
    const cur = strip.spiKhz ?? 0;
    return cur && !SPI_KHZ_CHOICES.includes(cur) ? [...SPI_KHZ_CHOICES, cur].sort((a, b) => a - b) : SPI_KHZ_CHOICES;
  }
  function spiPinsOk(strip: LedStripConfig): boolean {
    const chip = settings.deviceInfo?.chip;
    return strip.pin !== strip.clockPin && !outputPinProblem(chip, strip.pin) && !outputPinProblem(chip, strip.clockPin);
  }
  function spiNote(index: number, strip: LedStripConfig): string | null {
    const chip = settings.deviceInfo?.chip;
    const dataProblem = outputPinProblem(chip, strip.pin);
    if (dataProblem) return `GPIO ${strip.pin} ${dataProblem}, so it can't send LED data. Choose another data pin.`;
    const clockProblem = outputPinProblem(chip, strip.clockPin);
    if (clockProblem) return `GPIO ${strip.clockPin} ${clockProblem}, so it can't send the LED clock. Choose another clock pin.`;
    if (strip.pin === strip.clockPin) return 'Data and clock need two different pins.';
    const owner = (settings.ledConfig?.strips ?? []).findIndex((s: LedStripConfig) => isFourWireChipset(s.chipset) && spiPinsOk(s));
    if (owner >= 0 && owner !== index) {
      return `Only one 4-wire strip can use hardware SPI, and Strip ${owner + 1} has it. This strip gets a slower software clock instead, which can garble the far end of a long strip.`;
    }
    if (strip.driver === 'bitbang') {
      return "The device couldn't give this strip hardware SPI, so it uses a slower software clock. Check the data and clock pins.";
    }
    return null;
  }
</script>

<div class="led-settings">
  {#if settings.ledConfigLoading}
    <p>Loading...</p>
  {:else if settings.ledConfig}
    <div class="led-config">
      <div class="strips-section">
        <div class="section-header">
          <h5>LED Strips ({settings.ledConfig.strips.length})</h5>
          <span class="add-buttons">
            <button class="btn primary small" onclick={() => onAddStrip(deviceId)}>Add Strip</button>
            {#if canNetwork}
              <button class="btn primary small" onclick={addNetworked}
                title="A strip whose pixels go over WiFi to another device (WLED, Art-Net, sACN or another ChromaBay)">Add Networked</button>
            {/if}
          </span>
        </div>
        {#if network.px > 0}
          <p class="net-total" class:over={network.capped > 0}>
            Networked: {network.px.toLocaleString()} LEDs ≈ {network.mbit.toFixed(1)} Mbit/s{network.capped ? ` at ${network.capped} frames a second` : ''}.
            {#if network.capped}
              That's more than WiFi carries well, so the device sends them {network.capped} times a second (patterns still render at full speed). Fewer networked LEDs send smoother.
            {/if}
          </p>
        {/if}

        {#each settings.ledConfig.strips as strip, index}
          {@const pl = parsedLayout(index)}
          {@const mode = modeOf(index, strip)}
          {@const net = isNetworkChipset(strip.chipset)}
          {@const usb = isUsbMatrixChipset(strip.chipset)}
          <div class="strip-card">
            <div class="strip-header">
              <h6>Strip {index + 1}{net ? ' · Networked' : ''}</h6>
              <button class="btn danger small" onclick={() => onRemoveStrip(deviceId, index)} disabled={settings.ledConfig.strips.length <= 1}>Remove</button>
            </div>
            <div class="strip-controls">
              {#if net}
              <NetworkStripTarget {strip} {deviceId} {onWifi} ownName={settings.deviceInfo?.name ?? ''}
                idFor={(base) => buildId(base, index)} onTarget={(t) => targetPicked(index, t)} />
              {:else}
              <div class="control-row">
                <label class="full">
                  Chipset:
                  <select id={buildId('chipset', index)} name="chipset" value={strip.chipset}
                    onchange={(e) => pickChipset(strip, parseInt(e.currentTarget.value))}>
                    <option value={LedChipsets.WS2812_RGB}>WS2812 RGB</option>
                    <option value={LedChipsets.SK6812_RGBW}>SK6812 RGBW</option>
                    <option value={LedChipsets.TM1814_RGBW}>TM1814 RGBW</option>
                    <option value={LedChipsets.WS2811_400KHZ}>WS2811 400KHz</option>
                    <option value={LedChipsets.TM1829_RGB}>TM1829 RGB</option>
                    <option value={LedChipsets.UCS8903_RGB}>UCS8903 RGB</option>
                    <option value={LedChipsets.UCS8904_RGBW}>UCS8904 RGBW</option>
                    <option value={LedChipsets.APA106_RGB}>APA106 RGB</option>
                    <option value={LedChipsets.FW1906_RGBCW}>FW1906 RGBCW</option>
                    <option value={LedChipsets.WS2805_RGBCW}>WS2805 RGBCW</option>
                    <option value={LedChipsets.TM1914_RGB}>TM1914 RGB</option>
                    <option value={LedChipsets.SM16825_RGBCW}>SM16825 RGBCW</option>
                    <option value={LedChipsets.APA102_SPI}>APA102 / DotStar (4-wire)</option>
                    <option value={LedChipsets.SK9822_SPI}>SK9822 (4-wire)</option>
                    {#if usb || (canUsbMatrix && usbMatrixAt < 0)}
                      <option value={LedChipsets.USB_MATRIX}>LOY SPACE 32×32 matrix (USB)</option>
                    {/if}
                  </select>
                </label>
              </div>
              {#if usb}
                {@const note = usbMatrixNote(strip.usbStatus, strip.usbFps)}
                <p class={note.ok ? 'layout-hint' : 'chipset-warn'}>{note.text}</p>
                <p class="layout-hint">The matrix uses the device's USB port, so firmware updates go over WiFi or Bluetooth.</p>
              {/if}
              {#if isSingleCoreChip(settings.deviceInfo?.chip) && !isFourWireChipset(strip.chipset)}
                <p class="chipset-warn">
                  ⚠ This device is single-core, so Bluetooth can interrupt the LED signal and make
                  one-wire chipsets (like WS2812) flicker. For steady output, choose a 4-wire
                  chipset (<strong>APA102</strong> / <strong>SK9822</strong>) wired with clock + data.
                </p>
              {/if}
              {#if !usb}
              <div class="control-row">
                <label>
                  Color Order:
                  <select id={buildId('colororder', index)} name="colororder" bind:value={strip.colorOrder}>
                    <option value={ColorOrders.RGB}>RGB</option>
                    <option value={ColorOrders.RBG}>RBG</option>
                    <option value={ColorOrders.GRB}>GRB</option>
                    <option value={ColorOrders.GBR}>GBR</option>
                    <option value={ColorOrders.BRG}>BRG</option>
                    <option value={ColorOrders.BGR}>BGR</option>
                  </select>
                </label>
                <label>
                  {isFourWireChipset(strip.chipset) ? 'Data Pin:' : 'Pin:'}
                  <input id={buildId('pin', index)} name="pin" type="number" min="0" max="48" bind:value={strip.pin} />
                </label>
              </div>
              {/if}
              {#if isFourWireChipset(strip.chipset)}
                <!-- 4-wire strips: the clock pin and its speed, side by side like color order + pin. -->
                <div class="control-row">
                  <label>
                    Clock Pin:
                    <input id={buildId('clockpin', index)} name="clockpin" type="number" min="0" max="48" bind:value={strip.clockPin} />
                  </label>
                  <label title="The SPI clock rate for this strip. Lower it if the far end of a long strip shows wrong colors or nothing.">
                    Clock Speed:
                    <select id={buildId('spikhz', index)} name="spikhz" value={(strip.spiKhz ?? 0).toString()}
                      onchange={(e) => { strip.spiKhz = parseInt(e.currentTarget.value); }}>
                      <option value="0">Default ({fmtKhz(defaultSpiKhz(strip.chipset))})</option>
                      {#each spiKhzChoices(strip) as k}
                        <option value={k.toString()}>{fmtKhz(k)}</option>
                      {/each}
                    </select>
                  </label>
                </div>
                {#if spiNote(index, strip)}
                  <p class="chipset-warn">⚠ {spiNote(index, strip)}</p>
                {/if}
              {/if}
              {/if}
              {#if !usb}
              <div class="shape-choice" role="radiogroup" aria-label="Strip shape">
                {#each (layoutSupported ? ['strip', 'matrix', 'custom'] : ['strip', 'matrix']) as m}
                  <button type="button" role="radio" aria-checked={mode === m} class:selected={mode === m}
                    onclick={() => setMode(index, strip, m as StripKind)}>
                    {m === 'strip' ? 'Strip' : m === 'matrix' ? 'Matrix' : 'Custom layout'}
                  </button>
                {/each}
              </div>
              {/if}
              <div class="control-row">
                {#if !usb}
                <label>
                  LEDs:
                  <input id={buildId('numleds', index)} name="numleds" type="number" min="1" max="1000"
                    placeholder="count" value={strip.numLeds ?? ''} oninput={(e) => onNumLeds(strip, e.currentTarget.value, mode)} />
                </label>
                {/if}
                {#if mode === 'matrix'}
                  <label>
                    Rotation:
                    <select id={buildId('rotation', index)} name="rotation" value={getRotation(strip.orientation).toString()} onchange={(e) => { strip.orientation = setRotation(strip.orientation, parseInt(e.currentTarget.value)); }}>
                      <option value="0">0° (No rotation)</option>
                      <option value="1">90° Clockwise</option>
                      <option value="2">180°</option>
                      <option value="3">270° Clockwise</option>
                    </select>
                  </label>
                {:else if mode === 'strip'}
                  <label>
                    Rotation:
                    <select id={buildId('rotation', index)} name="rotation" value={stripRotation(strip).toString()} onchange={(e) => applyStripRotation(strip, parseInt(e.currentTarget.value))}>
                      <option value="0">0° (left → right)</option>
                      <option value="1">90° (top → bottom)</option>
                      <option value="2">180° (right → left)</option>
                      <option value="3">270° (bottom → top)</option>
                    </select>
                  </label>
                {/if}
              </div>
              {#if mode === 'matrix'}
              {#if !usb}
              <div class="control-row">
                <label>
                  Width:
                  <input id={buildId('width', index)} name="width" type="number" min="1" max="500"
                    placeholder="auto" value={strip.width ?? ''} oninput={(e) => onWidth(strip, e.currentTarget.value)} />
                </label>
                <label>
                  Height:
                  <input id={buildId('height', index)} name="height" type="number" min="1" max="500"
                    placeholder="auto" value={strip.height ?? ''} oninput={(e) => onHeight(strip, e.currentTarget.value)} />
                </label>
              </div>
              {/if}
              <div class="control-row">
                <label class="checkbox-label">
                  <input id={buildId('flip', index)} name="flip" type="checkbox" checked={getFlipH(strip.orientation)} onchange={(e) => { strip.orientation = setFlipH(strip.orientation, e.currentTarget.checked); }} />
                  Flip Horizontally
                </label>
                {#if !usb}
                <label class="checkbox-label">
                  <input id={buildId('serpentine', index)} name="serpentine" type="checkbox" checked={getSerpentine(strip.orientation)} onchange={(e) => { strip.orientation = setSerpentine(strip.orientation, e.currentTarget.checked); }} />
                  Serpentine Layout
                </label>
                {/if}
              </div>
              {/if}
              {#if mode === 'custom'}
              <div class="custom-layout">
                <p class="layout-hint">
                  Paste a layout map: <code>{'{ "width": W, "height": H, "map": [ledIndex per cell, -1 = gap] }'}</code>,
                  or map it with the camera. Applied immediately and saved to the device.
                  {#if (settings.deviceInfo?.feat ?? 0) < 2}
                    <strong>This device's firmware supports only ~250 cells; update it (Firmware Update above) for larger layouts.</strong>
                  {/if}
                  {#if !onDevice[index]}
                    <strong>No layout on the device yet: until you apply one, it shows as a strip.</strong>
                  {/if}
                </p>
                <textarea
                  class="layout-json"
                  rows="3"
                  placeholder={'{ "width": 8, "height": 4, "map": [0,1,2,...] }'}
                  bind:value={layoutJson[index]}></textarea>
                <div class="layout-actions">
                  <button class="btn primary small" onclick={() => applyLayout(index)}>Apply layout</button>
                  <button class="btn secondary small" onclick={() => loadCurrentLayout(index)}>Load current</button>
                  <button class="btn secondary small" onclick={() => downloadLayout(index)}>⬇ Download layout</button>
                  <button class="btn secondary small" onclick={() => clearLayout(index)}>Clear layout</button>
                  <button class="btn secondary small" onclick={() => (autoLayoutStrip = index)}>📷 Auto-map (camera)</button>
                  {#if layoutMsg[index]}<span class="layout-msg">{layoutMsg[index]}</span>{/if}
                </div>
                {#if pl}
                  <LayoutPreview width={pl.width} height={pl.height} map={pl.map} />
                {/if}
              </div>
              {:else}
                {#if onDevice[index]}
                  <p class="layout-hint">
                    <strong>This strip still has a custom layout on the device, and it overrides these settings.</strong>
                    Remove it to use them. Download it first to keep a copy you can apply again later.
                  </p>
                  <button class="btn secondary small" onclick={() => downloadLayout(index)}>⬇ Download current layout</button>
                  <button class="btn danger small" onclick={() => clearLayout(index)}>Remove custom layout</button>
                  {#if layoutMsg[index]}<span class="layout-msg">{layoutMsg[index]}</span>{/if}
                {:else if layoutMsg[index]}
                  <p class="layout-hint">{layoutMsg[index]}</p>
                  <button class="btn secondary small" onclick={() => loadCurrentLayout(index)}>Load current</button>
                {/if}
                {@const cp = configPreview(strip)}
                {#if cp}
                  <div><LayoutPreview width={cp.width} height={cp.height} map={cp.map} /></div>
                {/if}
              {/if}
              {#if !net}
              <details class="sub-section">
                <summary>Color correction</summary>
                <div class="control-row">
                  <label>
                    Gamma (1.0 = none, ~2.5 max)
                    <input id={buildId('gamma', index)} name="gamma" type="number" min="1.0" max="3.0" step="0.1"
                      value={strip.gamma ?? 1.0} oninput={(e) => { strip.gamma = parseFloat(e.currentTarget.value) || 1.0; }} />
                  </label>
                  <label class="whitepoint-label">
                    White balance
                    <span class="whitepoint-row">
                      <input id={buildId('whitepoint', index)} name="whitepoint" type="color"
                        value={strip.whitePoint ?? '#ffffff'} oninput={(e) => { strip.whitePoint = e.currentTarget.value; }} />
                      <span class="whitepoint-gains">
                        R×{gain(strip.whitePoint, 1)} G×{gain(strip.whitePoint, 3)} B×{gain(strip.whitePoint, 5)}
                      </span>
                    </span>
                  </label>
                  {#if !usb}
                  <label class="checkbox-label">
                    <input id={buildId('dither', index)} name="dither" type="checkbox"
                      checked={strip.dither ?? true} onchange={(e) => { strip.dither = e.currentTarget.checked; }} />
                    Temporal dithering (smoother low brightness; auto-enables only on small/fast strips)
                  </label>
                  {/if}
                </div>
              </details>
              {/if}
            </div>
          </div>
        {/each}
      </div>


    </div>
  {:else}
    <p>Loading LED configuration automatically...</p>
  {/if}
</div>

{#if autoLayoutStrip !== null}
  <AutoLayoutModal
    deviceId={deviceId}
    stripIndex={autoLayoutStrip}
    numLeds={settings.ledConfig?.strips?.[autoLayoutStrip]?.numLeds ?? 0}
    onClose={() => (autoLayoutStrip = null)}
  />
{/if}

<style>
  /* Strip / Matrix / Custom layout: a segmented choice. */
  .shape-choice {
    display: flex;
    margin-bottom: 0.75rem;
    border: 1px solid rgba(255, 255, 255, 0.3);
    border-radius: 8px;
    overflow: hidden;
  }
  .shape-choice button {
    flex: 1;
    padding: 0.5rem 0.25rem;
    border: none;
    background: transparent;
    color: white;
    font-size: 0.85rem;
    cursor: pointer;
  }
  .shape-choice button + button { border-left: 1px solid rgba(255, 255, 255, 0.3); }
  .shape-choice button.selected { background: rgba(59, 130, 246, 0.6); font-weight: 600; }
  .custom-layout { margin-bottom: 0.75rem; }
  /* Buttons match the devices page. Svelte scopes styles per-file, so this component
     needs its own copy of the .btn rules (the page's don't reach in here). Keep in sync
     with the .btn block in src/routes/devices/+page.svelte. */
  .btn {
    padding: 0.75rem 1.5rem;
    border: none;
    border-radius: 8px;
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.3s ease;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 0.5rem;
  }

  .btn.primary {
    background: linear-gradient(135deg, #3b82f6, #1d4ed8);
    color: white;
  }

  .btn.secondary {
    background: rgba(255, 255, 255, 0.1);
    color: white;
    border: 1px solid rgba(255, 255, 255, 0.3);
  }

  .btn.danger {
    background: linear-gradient(135deg, #ef4444, #dc2626);
    color: white;
  }

  .btn.small {
    padding: 0.5rem 1rem;
    font-size: 0.8rem;
  }

  .btn:hover:not(:disabled) {
    transform: translateY(-1px);
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
  }

  .btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .led-config label {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 1rem;
  }

  .section-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 1rem;
  }

  .section-header h5 {
    margin: 0;
  }
  .net-total { margin: -0.5rem 0 1rem; font-size: 0.8rem; opacity: 0.8; }
  .net-total.over { opacity: 1; color: #fbbf24; }
  .add-buttons { display: flex; gap: 0.5rem; flex-wrap: wrap; justify-content: flex-end; }

  .strip-card {
    background: rgba(255, 255, 255, 0.03);
    border-radius: 6px;
    padding: 1rem;
    margin-bottom: 1rem;
    border: 1px solid rgba(255, 255, 255, 0.1);
  }

  .strip-header {
    display: flex;
    justify-content: space-between;
    align-items: center;
    margin-bottom: 1rem;
  }

  .strip-header h6 {
    margin: 0;
  }

  /* Two compact fields per row so they fit a narrow phone screen without overflowing. */
  .control-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem 1rem;
    margin-bottom: 0.75rem;
    align-items: end;
  }

  .chipset-warn {
    margin: -0.25rem 0 0.75rem;
    padding: 0.5rem 0.7rem;
    font-size: 0.8rem;
    line-height: 1.4;
    color: #fbbf24;
    background: rgba(234, 179, 8, 0.1);
    border: 1px solid rgba(234, 179, 8, 0.3);
    border-radius: 6px;
  }

  /* A field that should take the whole row (e.g. the long Chipset dropdown). */
  .control-row label.full {
    grid-column: 1 / -1;
  }

  .control-row label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
    font-size: 0.85rem;
  }

  /* Checkboxes read better as [box] label on one line. */
  .control-row label.checkbox-label {
    flex-direction: row;
    align-items: center;
    gap: 0.4rem;
  }
  .control-row label.checkbox-label input {
    width: auto;
  }

  .control-row input,
  .control-row select {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    /* The device-settings field look; the same values are applied to every other panel's
       fields from the devices page (.device-settings rules there). */
    padding: 0.45rem 0.55rem;
    border: 1px solid rgba(255, 255, 255, 0.25);
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.25);
    color: white;
    font-size: 0.9rem;
  }

  /* Checkboxes are auto-width, sitting inline with their label text. */
  .control-row label.checkbox-label input {
    width: auto;
  }

  /* Collapsible sub-sections (Color correction, Custom Layout). */
  .sub-section {
    margin-top: 0.75rem;
    border-top: 1px solid rgba(255, 255, 255, 0.08);
    padding-top: 0.5rem;
  }
  .sub-section summary {
    cursor: pointer;
    font-size: 0.9rem;
    opacity: 0.85;
    padding: 0.25rem 0;
  }
  .sub-section[open] summary {
    margin-bottom: 0.5rem;
  }

  .control-row input:focus,
  .control-row select:focus {
    outline: 1px solid var(--accent-color);
    border-color: var(--accent-color);
  }

  /* White-balance: color swatch beside its computed per-channel gains. */
  .whitepoint-row {
    display: flex;
    align-items: center;
    gap: 0.6rem;
  }
  .whitepoint-row input[type='color'] {
    width: 3rem;
    height: 2rem;
    padding: 0.1rem;
    cursor: pointer;
  }
  .whitepoint-gains {
    font-size: 0.8rem;
    opacity: 0.8;
    font-variant-numeric: tabular-nums;
  }

  /* Keep two columns on phones too (the whole point — fields shouldn't each get
     their own line); just tighten the gaps. */
  @media (max-width: 768px) {
    .control-row {
      gap: 0.6rem 0.6rem;
    }
  }
</style> 