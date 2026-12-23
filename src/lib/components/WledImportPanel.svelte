<script lang="ts">
  // Import from WLED by hand: from its backup files (cfg.json, presets.json, ledmap.json... pick
  // any of them at once), from a WLED still running on the network, or what the converter saved
  // before flashing. Most conversions don't need this: the app applies WLED's settings by itself
  // on first connect (wledMigration.ts). Picking files is an explicit request, so it's written to
  // the device right away; a WLED on the network may be another board with other pins, so there
  // you choose what to take.
  //
  // Lives under Firmware in the Hardware tab. It writes the same `settings.ledConfig` the LEDs
  // tab edits; that tab isn't mounted meanwhile, and re-reads the config and layouts when you
  // go back to it.
  import { uploadStripLayout } from '$lib/ble';
  import { recordStripLayout } from '$lib/stores/deviceLayoutStore';
  import {
    wledConfigToChromaBay, wledLedmapToLayout, describeWledImport, loadSavedWledImport, clearSavedWledImport, sortWledFiles,
    withoutNetworkStrips, type WledImport,
  } from '$lib/wledImport';
  import { applyWledImport, saveWledPatterns, wledPresetsForStrip } from '$lib/wledMigration';
  import { wledPresetWarnings, type WledPresets } from '$lib/wledPresets';
  import { canFetchFromWled, fetchFromWled, isEsp8266 } from '$lib/wledFetch';
  import { NETWORK_OUTPUT_FEAT } from '$lib/ble';

  let { settings, deviceId, onSaveConfig, onWledImport }: {
    settings: any;
    deviceId: string;
    onSaveConfig: (deviceId: string) => void | Promise<void>;
    onWledImport?: (deviceId: string, r: WledImport) => void;
  } = $props();

  let wledSaved = $state(loadSavedWledImport());
  // Bound, not derived: a plain `open={...}` is applied again on every update, closing the section
  // on whoever opened it.
  let open = $state(!!loadSavedWledImport());
  let wledMsg = $state('');
  let wledWarnings = $state<string[]>([]);
  let busy = $state(false);

  const canFetch = canFetchFromWled();
  let address = $state('');
  let found = $state.raw<{ from: string; imp: WledImport } | null>(null);

  /** One import at a time, with the outcome (or the reason it failed) shown below. */
  async function run(work: () => Promise<void>) {
    if (busy) return;
    busy = true;
    wledWarnings = [];
    try { await work(); } catch (err: any) { wledMsg = err?.message ?? String(err); } finally { busy = false; }
  }

  async function applyWled(full: WledImport, from: string) {
    if (!settings.ledConfig) throw new Error("The device's settings haven't loaded yet; try again in a moment.");
    const info = settings.deviceInfo;
    const r = (info?.feat ?? 1) >= NETWORK_OUTPUT_FEAT ? full : withoutNetworkStrips(full);
    if (!r.config.strips.length) throw new Error('WLED only sent to other devices; update this one\'s firmware first, then import again.');
    wledMsg = 'Saving to the device…';
    settings.ledConfig.strips = r.config.strips.map((s) => ({ ...s }));
    settings.ledConfig.globalBrightness = r.config.globalBrightness;
    onWledImport?.(deviceId, r);
    try {
      await onSaveConfig(deviceId);
    } catch (err: any) {
      wledWarnings = r.warnings;
      throw new Error(`Filled in from ${from}, but saving failed (${err?.message ?? err}). Check the values on the LEDs tab; any change you make there is sent again.`);
    }
    const failed = await applyWledImport(deviceId, full, {
      rename: false, info, configDone: true, clearLayouts: true, onLayout: (i, l) => recordStripLayout(deviceId, i, l),
    });
    wledWarnings = [...r.warnings, ...failed];
    if (r.presets) await installPresets(r.presets, r.bootPreset);
    wledMsg = `Imported from ${from} and saved to the device: ${describeWledImport(r)}.`;
  }

  async function installPresets(presets: WledPresets, boot?: number) {
    const install = await saveWledPatterns(presets, boot);
    if (!install) return 0;
    wledMsg = `Putting ${presets.patterns.length} preset${presets.patterns.length > 1 ? 's' : ''} on the device…`;
    wledWarnings = [...wledWarnings, ...await install(deviceId)];
    return presets.patterns.length;
  }

  async function onlyPresets(presets: WledPresets | undefined, from: string) {
    if (!presets) throw new Error(`No presets in ${from}.`);
    wledWarnings = wledPresetWarnings(presets);
    const n = await installPresets(presets);
    wledMsg = n ? `${n} preset${n > 1 ? 's' : ''} from ${from} ${n > 1 ? 'are' : 'is'} now in My Patterns.` : `No preset in ${from} is a look ChromaBay can show.`;
  }

  async function onWledFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const picked = [...(input.files ?? [])];
    input.value = '';
    if (!picked.length) return;
    await run(async () => {
      const texts = await Promise.all(picked.map(async (f) => ({ name: f.name, text: await f.text() })));
      const { cfg, files } = sortWledFiles(texts);
      const names = picked.map((f) => f.name).join(' + ');
      if (cfg) return applyWled(wledConfigToChromaBay(cfg, files), names);
      if (!files.ledmap && !files.presets) throw new Error("Those files aren't WLED's cfg.json, presets.json or ledmap.json.");
      const s0 = settings.ledConfig?.strips?.[0];
      const done: string[] = [];
      if (files.ledmap) {
        const lay = wledLedmapToLayout(files.ledmap, s0?.width && s0?.height ? { width: s0.width, height: s0.height } : undefined);
        if (!lay) throw new Error("That ledmap.json couldn't be read.");
        await uploadStripLayout(deviceId, 0, lay);
        recordStripLayout(deviceId, 0, lay);
        done.push(`Layout ${lay.width}×${lay.height} from ${names} saved on strip 1.`);
      }
      if (files.presets) {
        await onlyPresets(wledPresetsForStrip(files.presets, s0, files), names);
        done.push(wledMsg);
      }
      wledMsg = done.join(' ');
    });
  }

  const applySavedWled = () => run(async () => {
    if (!wledSaved) return;
    await applyWled(wledSaved.result, 'the WLED device you converted');
    clearSavedWledImport();
    wledSaved = null;
  });

  const readFromNetwork = () => run(async () => {
    found = null;
    wledMsg = '';
    const d = await fetchFromWled(address, (what) => (wledMsg = `Reading its ${what}…`));
    found = { from: d.name ? `“${d.name}”` : address.trim(), imp: wledConfigToChromaBay(d.cfg, d.files) };
    wledMsg = '';
    if (isEsp8266(d.arch)) wledWarnings = ['That WLED runs on an ESP8266, whose GPIO numbers differ from this board\'s: check the pins on the LEDs tab afterwards.'];
  });
  const useFound = (presetsOnly: boolean) => run(async () => {
    if (!found) return;
    const { imp, from } = found;
    await (presetsOnly ? onlyPresets(imp.presets, from) : applyWled(imp, from));
    found = null;
  });
</script>

<details class="wled-import" bind:open>
  <summary>Import from WLED</summary>
  {#if wledSaved}
    <p class="note">Settings saved from a WLED device before it was converted: {describeWledImport(wledSaved.result)}.</p>
    <div class="actions">
      <button class="btn primary" onclick={applySavedWled} disabled={busy}>Use these settings</button>
      <button class="btn" onclick={() => { clearSavedWledImport(); wledSaved = null; }} disabled={busy}>Discard</button>
    </div>
  {/if}
  <p class="note">A board converted from WLED brings its settings and presets over by itself when you first connect. To import by hand, pick WLED's backups (Config → Security &amp; Updates → Backup configuration and Backup presets), and its <code>ledmap.json</code> or <code>2d-gaps.json</code> if you made one. They are saved to this device straight away; presets become patterns.</p>
  <label class="btn file-btn" class:off={busy}>
    Choose WLED files…
    <input type="file" accept=".json,application/json" multiple onchange={onWledFile} disabled={busy} hidden />
  </label>
  {#if canFetch}
    <form class="net" onsubmit={(e) => { e.preventDefault(); readFromNetwork(); }}>
      <label for="wled-address-{deviceId}">Or read a WLED on your network</label>
      <div class="actions">
        <input id="wled-address-{deviceId}" type="text" inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false"
          placeholder="192.168.1.20 or wled-desk.local" bind:value={address} disabled={busy} />
        <button class="btn" type="submit" disabled={busy || !address.trim()}>Read</button>
      </div>
    </form>
  {/if}
  {#if found}
    <p class="note">Found {describeWledImport(found.imp)}.</p>
    <div class="actions">
      <button class="btn primary" onclick={() => useFound(false)} disabled={busy}>Use all of it</button>
      {#if found.imp.presets?.patterns.length}<button class="btn" onclick={() => useFound(true)} disabled={busy}>Only the presets</button>{/if}
    </div>
  {/if}
  <div aria-live="polite">
    {#if wledMsg}<p class="note msg">{wledMsg}</p>{/if}
    {#each wledWarnings as w}<p class="note warn">⚠ {w}</p>{/each}
  </div>
</details>

<style>
  .wled-import { margin-top: 0.5rem; padding: 0.6rem 0.75rem; border-radius: 10px;
    background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.1); }
  summary { cursor: pointer; font-size: 0.9rem; font-weight: 600; }
  .note { font-size: 0.82rem; margin: 0.5rem 0; opacity: 0.85; line-height: 1.4; }
  .note.msg { font-weight: 600; opacity: 1; }
  .note.warn { color: #fbbf24; }
  .actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  .net { margin-top: 0.75rem; }
  .net label { display: block; font-size: 0.82rem; opacity: 0.85; margin-bottom: 0.35rem; }
  .net input { flex: 1; min-width: 10rem; max-width: 18rem; padding: 0.45rem 0.6rem; border-radius: 8px; font-size: 1rem;
    color: inherit; background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.2); }
  .btn:disabled, .btn.off { opacity: 0.5; cursor: not-allowed; }
  .btn { display: inline-block; padding: 0.45rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.82rem; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #4f8cff; border-color: #4f8cff; }
</style>
