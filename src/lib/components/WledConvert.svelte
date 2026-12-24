<script lang="ts">
  // "Convert a WLED device to ChromaBay." Two paths:
  //  - Automated (NATIVE only): the app POSTs the firmware to WLED's /update over the
  //    device's AP. Web can't (a secure page can't do cleartext HTTP — mixed content).
  //  - Manual (EVERYWHERE): download the .bin and upload it in WLED's own web UI.
  // Both use the same firmware everyone else gets (the automated path from the offline
  // cache so it works with no internet; the manual path via a direct download link).
  // Also documents the REVERSE (ChromaBay -> WLED): grab WLED's own firmware and flash it
  // over USB, or via the app's in-app "Install from a file" (unsigned) OTA — text only.
  import { Capacitor } from '@capacitor/core';
  import { listCachedFirmware, getFirmware } from '$lib/firmwareCache';
  import { flashFirmwareViaWledHttp, WLED_AP_HOST, WLED_AP_SSID, WLED_AP_PASS } from '$lib/wledOta';
  import { fetchFirmwareRegistry, resolveFirmware, prefetchFirmware, firmwareCacheKey } from '$lib/ble';
  import FirmwareDownloads from './FirmwareDownloads.svelte';
  import { firmwareRegistryUrl } from '$lib/channel';
  import { wledConfigToChromaBay, describeWledImport, saveWledImport } from '$lib/wledImport';
  import { fetchFromWled, wledHost, wledChip, isEsp8266, type WledDump } from '$lib/wledFetch';

  const isNative = Capacitor.getPlatform() !== 'web';
  // Main's firmware, or the experimental channel picked on the Devices page ($lib/channel.ts).
  const REGISTRY_URL = firmwareRegistryUrl();

  let open = $state(false);
  // Where the WLED is: its own access point, or its address on the network we're both on.
  let address = $state(WLED_AP_HOST);
  let cached = $state<{ key: string; version: string; date: string; cachedAt: number }[]>([]);
  let preparing = $state(false);
  // Cache key of the image resolved for a WLED board (set once the registry is reachable).
  let targetKey = $state<string | null>(null);
  // The cache holds every chip and both WiFi variants (the startup prefetch fills it), so pick
  // the classic-ESP32 image explicitly: the one just resolved, or offline the newest cached
  // classic-ESP32 no-WiFi build (paths are …/<version>/<chip>/firmware-nowifi.bin).
  let target = $derived(
    cached.find((c) => c.key === targetKey) ??
      cached.find((c) => c.key.endsWith('/esp32/firmware-nowifi.bin')) ??
      null
  );
  let ready = $derived(target !== null);
  let busy = $state(false);
  let message = $state('');
  let result = $state<'idle' | 'sent' | 'confirmed' | 'error'>('idle');

  async function toggle() {
    open = !open;
    if (open && isNative) prepare();
  }

  /** The image for a chip other than the classic ESP32: the newest cached no-WiFi build for it. */
  const cachedFor = (chip: string) =>
    chip === 'esp32' ? target : cached.find((c) => c.key.endsWith(`/${chip}/firmware-nowifi.bin`)) ?? null;

  // Fetch the ChromaBay firmware and stash it locally so the conversion works once we're
  // joined to the WLED device's WiFi (which has no internet). Needs internet, so we do it
  // the moment this section opens. WLED boards are classic ESP32 with ≥1.4MB app slots, so
  // the no-WiFi build always fits; once it's ChromaBay it can upgrade to the WiFi build OTA.
  async function prepare() {
    preparing = true;
    try {
      cached = await listCachedFirmware();
      const reg = await fetchFirmwareRegistry(REGISTRY_URL);
      const entry = resolveFirmware(reg, 'esp32').recommended;
      if (entry) {
        const base = 'https://chromabay.app';
        await prefetchFirmware(entry.version, entry.date, `${base}/${entry.path}`, `${base}/${entry.signaturePath}`);
        targetKey = firmwareCacheKey(entry.version, `${base}/${entry.path}`);
      }
      cached = await listCachedFirmware();
    } catch { /* offline / registry unreachable — the readiness note tells the user */ }
    finally { preparing = false; }
  }

  function fail(text: string) { message = text; result = 'error'; busy = false; }

  async function convert() {
    const host = wledHost(address);
    if (!host) return fail("That isn't an address. Use the one that opens WLED in a browser, like 192.168.1.20.");
    if (!target) return fail('Firmware not ready. Connect to the internet and reopen this section.');

    busy = true; result = 'idle'; message = 'Reading its WLED settings…';
    // Keep WLED's own settings before they're overwritten, so the device can have
    // them once it runs ChromaBay. Best effort: a failure here never blocks the conversion.
    let keptNote = '';
    let dump: WledDump | null = null;
    try {
      dump = await fetchFromWled(host);
      const parsed = wledConfigToChromaBay(dump.cfg, dump.files);
      saveWledImport(dump.cfg, dump.files);
      keptNote = ` Its WLED settings (${describeWledImport(parsed)}) will be applied automatically when you connect to it.`;
    } catch (e) {
      console.warn('[WLED convert] could not read WLED config (continuing):', e);
    }
    // The wrong chip's image would only be refused, or worse. WLED says which chip it runs on;
    // one too old to say is a classic ESP32 (or an ESP8266, whose WLED refuses the image).
    if (isEsp8266(dump?.arch)) return fail("That board has an ESP8266, which can't run ChromaBay; nothing was changed. You can move its settings to an ESP32: connect that, then Show Settings → Firmware → Import from WLED.");
    if (dump?.arch && !wledChip(dump.arch)) return fail(`There is no ChromaBay firmware for that board's chip (${dump.arch}); nothing was changed.`);
    if ((dump?.cfg as any)?.ota?.lock) return fail("WLED's wireless updates are locked. Unlock them in WLED (Config → Security & Updates), then try again.");
    const image = cachedFor(wledChip(dump?.arch) ?? 'esp32');
    if (!image) return fail(`The firmware for that board's chip (${dump?.arch}) isn't on this phone yet. Connect to the internet and reopen this section.`);
    const fw = await getFirmware(image.version, image.key);
    if (!fw) return fail('Firmware could not be read. Connect to the internet and reopen this section.');
    try {
      const r = await flashFirmwareViaWledHttp(fw.bin, host, (m) => (message = m));
      result = r.confirmed ? 'confirmed' : 'sent';
      message += keptNote;
    } catch (e: any) {
      result = 'error';
      message = `Couldn't reach the device. Make sure you're joined to its "${WLED_AP_SSID}" WiFi, or on the same network as it. (${e?.message ?? e})`;
    } finally {
      busy = false;
    }
  }
</script>

<div class="method">
  <button class="method-head" onclick={toggle} aria-expanded={open}>
    <span class="chev">{open ? '▾' : '▸'}</span>
    <span>Convert a WLED device</span>
  </button>

  {#if open}
    <div class="method-body">

      {#if isNative}
        <!-- Automated path (native app only) -->
        <div class="path">
          <h5>Let the app do it</h5>
          <p class="lead">Flash ChromaBay onto a WLED board over its WiFi — no cable.</p>
          <ol>
            <li>If the WLED device is on your WiFi, enter its address below. Otherwise, in
              <strong>Settings → WiFi</strong>, join its own network <code>{WLED_AP_SSID}</code>
              (password <code>{WLED_AP_PASS}</code>), then come back here and leave the address as it is.</li>
            <li>Tap <strong>Convert</strong>. The device reboots into ChromaBay when it's done.</li>
          </ol>
          {#if preparing}
            <p class="cached">Getting firmware ready…</p>
          {:else if !ready}
            <p class="warn">Couldn't get the firmware — connect to the internet and reopen this section (it's needed before you join the WLED WiFi).</p>
          {:else}
            <p class="cached">✓ Firmware ready.</p>
          {/if}
          <label class="address">Address
            <input type="text" inputmode="url" autocapitalize="none" autocorrect="off" spellcheck="false" bind:value={address} disabled={busy} />
          </label>
          <button class="btn primary" onclick={convert} disabled={busy || !ready}>
            {busy ? 'Uploading…' : 'Convert this device'}
          </button>
          {#if message}
            <p class="msg" class:ok={result === 'confirmed'} class:sent={result === 'sent'} class:err={result === 'error'}>{message}</p>
          {/if}
          <p class="fineprint">For ESP32, ESP32-S3 and ESP32-C3 boards. ESP8266 boards can't run ChromaBay.
            Confirmation is best-effort — WLED reboots mid-reply, so if the board restarts and its
            LEDs change, it worked. (New; unverified on hardware.)</p>
        </div>
      {/if}

      <!-- Manual path (works everywhere) -->
      <div class="path">
        <h5>Or do it yourself</h5>
        <ol>
          <li>Download the ChromaBay <strong>firmware .bin</strong> for your board's chip (below).</li>
          <li>Open the device's WLED web UI (e.g. <code>http://4.3.2.1</code> on its AP, or its IP on your network).</li>
          <li>Go to <strong>Config → Security &amp; Updates</strong> and, under <strong>Manual OTA update</strong>, choose the ChromaBay file and upload. WLED reboots into ChromaBay.</li>
          <li>Connect to it in this app. WLED's settings are still on the board and are applied automatically. If they don't come across, import WLED's <strong>Backup configuration</strong> (best saved before you start) under the device's <strong>Show Settings → Firmware → Import from WLED</strong>.</li>
        </ol>
        <FirmwareDownloads kind="app" />
      </div>

      <!-- Reverse: ChromaBay → WLED -->
      <div class="path">
        <h5>Going back to WLED</h5>
        <p class="lead">ChromaBay doesn't run a web server, so there's no captive-portal upload to
          reverse. Instead, get WLED's own firmware and flash it — over USB, or with ChromaBay's
          in-app manual update.</p>
        <ol>
          <li><strong>Get WLED firmware for your board.</strong> Easiest is
            <a class="dl" href="https://install.wled.me" target="_blank" rel="noopener">install.wled.me</a>
            (their official web installer). To flash it yourself, download the matching
            <code>.bin</code> from
            <a class="dl" href="https://github.com/wled/WLED/releases" target="_blank" rel="noopener">WLED's releases</a>
            — pick the build for your chip (e.g. <code>ESP32</code>).</li>
          <li><strong>Flash over USB (most reliable).</strong> Plug the board into a computer and use
            install.wled.me, or the <em>Flash a new board over USB</em> option above. This works
            for any chip and can always recover a device.</li>
          <li><strong>Or flash in-app, no cable.</strong> On a connected device open
            <strong>Show Settings → Firmware Update → Install from a file</strong>, pick the WLED
            <code>.bin</code>, leave the signature empty, and flash the <em>unsigned</em> image. The
            app shows how to tell the device you're there: switching it on three times, or a button.</li>
        </ol>
        <p class="fineprint">The image must be built for this device's chip (ESP32) — a mismatched
          image is rejected, and a bad flash may need USB recovery. WLED is unsigned, so the in-app
          update will warn that nothing checks the file; that's expected here.</p>
      </div>
    </div>
  {/if}
</div>

<style>
  .method { border-top: 1px solid rgba(255, 255, 255, 0.12); padding-top: 1.25rem; }
  .method-head {
    /* Arrow before the title, like the page's other disclosures (not a screen away from it). */
    width: 100%; display: flex; justify-content: flex-start; gap: 0.5rem; align-items: center;
    background: none; border: none; color: inherit; cursor: pointer; text-align: left;
    font-size: 1.05rem; font-weight: 600; opacity: 0.95; padding: 0;
  }
  .chev { opacity: 0.7; width: 0.8rem; flex: none; }
  .method-body { margin-top: 0.75rem; font-size: 0.9rem; }
  .lead { opacity: 0.9; margin: 0 0 0.75rem; }
  .path { padding: 0.75rem 0; }
  .path + .path { border-top: 1px solid rgba(255, 255, 255, 0.08); }
  h5 { margin: 0 0 0.5rem; font-size: 0.95rem; opacity: 0.9; }
  ol { margin: 0 0 0.5rem; padding-left: 1.2rem; line-height: 1.5; }
  code { background: rgba(255, 255, 255, 0.12); padding: 0.05rem 0.3rem; border-radius: 4px; }
  .dl { color: #93c5fd; font-weight: 600; }
  .warn { color: #fbbf24; }
  .cached { opacity: 0.85; }
  .address { display: flex; align-items: center; gap: 0.5rem; margin: 0 0 0.75rem; }
  .address input { flex: 1; min-width: 0; max-width: 16rem; padding: 0.45rem 0.6rem; border-radius: 8px; font: inherit;
    font-size: 1rem; color: inherit; background: rgba(255, 255, 255, 0.08); border: 1px solid rgba(255, 255, 255, 0.2); }
  .msg { margin-top: 0.6rem; }
  .msg.ok { color: #4ade80; }
  .msg.sent { color: #93c5fd; }
  .msg.err { color: #f87171; }
  .fineprint { margin-top: 0.6rem; font-size: 0.78rem; opacity: 0.6; line-height: 1.4; }
  .btn {
    padding: 0.5rem 1rem; border: none; border-radius: 8px; font-size: 0.9rem; font-weight: 600;
    cursor: pointer; color: white; background: linear-gradient(135deg, #3b82f6, #1d4ed8);
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
