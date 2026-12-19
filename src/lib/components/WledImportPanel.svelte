<script lang="ts">
  // Import LED settings from WLED: its cfg.json and/or ledmap.json (pick both at once), or the
  // config the converter saved before flashing. Most conversions don't need this: the app
  // applies WLED's settings by itself on first connect (wledMigration.ts). Picking files is an
  // explicit request, so it's written to the device right away, layout included.
  //
  // Lives under Firmware in the Hardware tab. It writes the same `settings.ledConfig` the LEDs
  // tab edits; that tab isn't mounted meanwhile, and re-reads the config and layouts when you
  // go back to it.
  import { uploadStripLayout } from '$lib/ble';
  import { recordStripLayout } from '$lib/stores/deviceLayoutStore';
  import {
    wledConfigToChromaBay, wledLedmapToLayout, describeWledImport, loadSavedWledImport, clearSavedWledImport,
    type WledImport, type WledLayout,
  } from '$lib/wledImport';

  let { settings, deviceId, onSaveConfig, onWledImport }: {
    settings: any;
    deviceId: string;
    onSaveConfig: (deviceId: string) => void | Promise<void>;
    onWledImport?: (deviceId: string, r: WledImport) => void;
  } = $props();

  let wledSaved = $state(loadSavedWledImport());
  let wledMsg = $state('');
  let wledWarnings = $state<string[]>([]);

  async function applyWled(r: WledImport | null, layout: WledLayout | null | undefined, from: string) {
    if (!settings.ledConfig) return;
    if (r) {
      settings.ledConfig.strips = r.config.strips.map((s) => ({ ...s }));
      settings.ledConfig.globalBrightness = r.config.globalBrightness;
      onWledImport?.(deviceId, r);
    }
    wledWarnings = r?.warnings ?? [];
    const lay = layout ?? r?.layout;
    try {
      if (r) await onSaveConfig(deviceId);
      if (lay) {
        await uploadStripLayout(deviceId, 0, lay);
        recordStripLayout(deviceId, 0, lay);
      }
      const what = [r ? describeWledImport(r) : '', !r && lay ? `layout ${lay.width}×${lay.height} on strip 1` : ''].filter(Boolean).join('');
      wledMsg = `Imported from ${from} and saved to the device: ${what}.`;
    } catch (err: any) {
      wledMsg = `Filled in from ${from}, but saving failed (${err?.message ?? err}). Check the values on the LEDs tab; any change you make there is sent again.`;
    }
  }

  async function onWledFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    input.value = '';
    if (!files.length) return;
    let cfgText: string | null = null, ledmapText: string | null = null;
    for (const f of files) {
      const t = await f.text();
      let j: any = null; try { j = JSON.parse(t); } catch { /* reported below */ }
      if (j?.hw?.led) cfgText = t; else if (Array.isArray(j?.map)) ledmapText = t;
    }
    const names = files.map((f) => f.name).join(' + ');
    try {
      if (cfgText) await applyWled(wledConfigToChromaBay(cfgText, ledmapText ?? undefined), null, names);
      else if (ledmapText) {
        const s0 = settings.ledConfig?.strips?.[0];
        const lay = wledLedmapToLayout(ledmapText, s0?.width && s0?.height ? { width: s0.width, height: s0.height } : undefined);
        if (!lay) throw new Error("That ledmap.json couldn't be read.");
        await applyWled(null, lay, names);
      } else throw new Error("Those files aren't WLED's cfg.json or ledmap.json.");
    } catch (err: any) {
      wledWarnings = [];
      wledMsg = err?.message ?? String(err);
    }
  }

  function applySavedWled() {
    if (!wledSaved) return;
    applyWled(wledSaved.result, null, 'the WLED device you converted');
    clearSavedWledImport();
    wledSaved = null;
  }
</script>

<details class="wled-import" open={!!wledSaved}>
  <summary>Import from WLED</summary>
  {#if wledSaved}
    <p class="note">Settings saved from a WLED device before it was converted: {describeWledImport(wledSaved.result)}.</p>
    <div class="actions">
      <button class="btn primary" onclick={applySavedWled}>Use these settings</button>
      <button class="btn" onclick={() => { clearSavedWledImport(); wledSaved = null; }}>Discard</button>
    </div>
  {/if}
  <p class="note">A board converted from WLED brings its settings over by itself when you first connect. To import by hand, pick WLED's <code>cfg.json</code> (Config → Security &amp; Updates → Backup configuration) and/or its <code>ledmap.json</code>: outputs, pins, LED counts, chipset, color order, matrix size, gamma, brightness, name, button and layout are saved to the device straight away.</p>
  <label class="btn file-btn">
    Choose cfg.json / ledmap.json…
    <input type="file" accept=".json,application/json" multiple onchange={onWledFile} hidden />
  </label>
  {#if wledMsg}<p class="note msg">{wledMsg}</p>{/if}
  {#each wledWarnings as w}<p class="note warn">⚠ {w}</p>{/each}
</details>

<style>
  .wled-import { margin-top: 0.5rem; padding: 0.6rem 0.75rem; border-radius: 10px;
    background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.1); }
  summary { cursor: pointer; font-size: 0.9rem; font-weight: 600; }
  .note { font-size: 0.82rem; margin: 0.5rem 0; opacity: 0.85; line-height: 1.4; }
  .note.msg { font-weight: 600; opacity: 1; }
  .note.warn { color: #fbbf24; }
  .actions { display: flex; gap: 0.5rem; }
  .btn { display: inline-block; padding: 0.45rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.82rem; font-weight: 600; cursor: pointer; }
  .btn.primary { background: #4f8cff; border-color: #4f8cff; }
</style>
