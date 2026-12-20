<script lang="ts">
  // Where a network strip sends its pixels: the target, the protocol, and where on the target
  // they start. Find asks the DEVICE to search its own network (it is the one that sends, so
  // its network is the one that matters) and adds the ChromaBays this app already knows.
  import type { LedStripConfig, NetFindResult, TargetShape } from '$lib/ble';
  import { NetworkProtocols, LedChipsets, findNetworkTargets, fetchNetworkTarget, validNetHost } from '$lib/ble';
  import { wifiDevices } from '$lib/stores/wifiDeviceStore';

  let {
    strip,
    deviceId,
    onWifi,
    ownName = '',
    idFor,
    onTarget,
  }: {
    strip: LedStripConfig;
    deviceId: string;
    /** The device is on WiFi this boot (Find, and sending, need it). */
    onWifi: boolean;
    ownName?: string;
    idFor: (base: string) => string;
    /**
     * Make this strip (and, for a target with several strips, more networked strips) match
     * the target. Returns what was done, for the line under the button.
     */
    onTarget: (t: TargetShape) => string;
  } = $props();

  const proto = $derived(NetworkProtocols.find((p) => p.chipset === strip.chipset) ?? NetworkProtocols[0]);

  // ---- Find ------------------------------------------------------------------------------
  type Row = NetFindResult & { fromApp?: boolean };
  let findOpen = $state(false);
  let finding = $state(false);
  let findMsg = $state('');
  let found = $state<Row[]>([]);

  const KIND_LABEL: Record<string, string> = { chromabay: 'ChromaBay', wled: 'WLED', artnet: 'Art-Net' };

  function merged(rows: NetFindResult[]): Row[] {
    const out: Row[] = [...rows];
    const seen = new Set(rows.flatMap((r) => [r.host.toLowerCase(), r.ip]));
    for (const d of $wifiDevices) {
      // Not the device itself, which may be known here only by the address it was added with.
      if (seen.has(d.host.toLowerCase()) || (ownName && d.name === ownName) || deviceId === `wifi:${d.host}`) continue;
      out.push({ name: d.name, host: d.host, ip: '', kind: 'chromabay', fromApp: true });
    }
    return out;
  }

  async function find() {
    findOpen = true;
    found = merged([]);
    if (!onWifi) {
      findMsg = 'Find searches the network this device is on, and it is on Bluetooth now. Switch it to WiFi under Connection, or type the target’s name or IP address.';
      return;
    }
    finding = true;
    findMsg = 'Searching the device’s network…';
    try {
      const r = await findNetworkTargets(deviceId);
      found = merged(r.found);
      findMsg = !r.link ? 'This device isn’t on a WiFi network right now.'
        : r.found.length ? '' : 'Nothing answered. Targets that don’t announce themselves can still be typed in.';
    } catch (e: any) {
      findMsg = 'Couldn’t search: ' + (e?.message ?? e);
    } finally {
      finding = false;
    }
  }

  // A ChromaBay shows a stream only with that protocol ticked under its own Connection settings.
  let pickedKind = $state('');

  async function pick(r: Row) {
    strip.host = r.host;
    pickedKind = r.kind;
    if (r.kind === 'artnet') {
      strip.chipset = LedChipsets.NET_ARTNET;
      strip.netOffset = r.uni ?? 0;
    } else {
      strip.chipset = LedChipsets.NET_DDP;
      strip.netOffset = 0;
    }
    strip.netPort = 0;
    findOpen = false;
    if (r.leds && !strip.numLeds) onTarget({ kind: r.kind, strips: [{ numLeds: r.leds, width: r.leds, height: 1, orientation: 0, layout: null }] });
    if ((r.kind === 'chromabay' || r.kind === 'wled') && onWifi) await copyShape();
  }

  // ---- Shape -----------------------------------------------------------------------------
  let shapeMsg = $state('');
  let copying = $state(false);

  async function copyShape() {
    if (!validNetHost(strip.host)) { shapeMsg = 'Enter the target first.'; return; }
    if (!onWifi) { shapeMsg = 'The device asks the target, so it needs to be on WiFi.'; return; }
    copying = true;
    shapeMsg = 'Asking the target…';
    try {
      const t = await fetchNetworkTarget(deviceId, strip.host!);
      if (t) {
        shapeMsg = onTarget(t);
      } else {
        shapeMsg = 'The target didn’t say its size. Enter the LED count below.';
      }
    } catch (e: any) {
      shapeMsg = 'Couldn’t ask the target: ' + (e?.message ?? e);
    } finally {
      copying = false;
    }
  }

  // ---- Status ----------------------------------------------------------------------------
  const status = $derived.by(() => {
    const st = strip.netStatus;
    if (!st) return '';
    if (st === 'nolink') return 'Not sending: the device is on Bluetooth. Switch it to WiFi to send.';
    if (st === 'nomem') return 'Not sending: this device doesn’t have the memory for a strip this big. Try fewer LEDs, or split them over several devices.';
    if (st === 'resolving') return `Looking up ${strip.host}…`;
    if (st === 'notfound') return `Can’t find ${strip.host} on the device’s network.`;
    return `Sending to ${strip.host}${st !== strip.host ? ` (${st})` : ''} · ${(strip.netFrames ?? 0).toLocaleString()} frames so far${strip.netFps ? ` · ${strip.netFps} a second (over the WiFi budget)` : ''}`;
  });
</script>

<div class="net-target">
  <div class="control-row">
    <label class="full">
      Sends to:
      <span class="host-row">
        <input id={idFor('nethost')} name="nethost" type="text" autocomplete="off" autocapitalize="off" spellcheck="false"
          placeholder="name.local or 192.168.x.x" value={strip.host ?? ''}
          oninput={(e) => { strip.host = e.currentTarget.value.trim(); }} />
        <button type="button" class="btn secondary small" onclick={find} disabled={finding}>{finding ? 'Finding…' : 'Find…'}</button>
      </span>
    </label>
  </div>

  {#if findOpen}
    <div class="find-panel">
      {#if findMsg}<p class="hint">{findMsg}</p>{/if}
      {#if found.length}
        <ul class="found">
          {#each found as r (r.host + r.kind)}
            <li>
              <button type="button" onclick={() => pick(r)}>
                <span class="name">{r.name || r.host}</span>
                <span class="meta">
                  {KIND_LABEL[r.kind] ?? r.kind}{r.leds ? ` · ${r.leds} LEDs` : ''}{r.kind === 'artnet' && r.uni != null ? ` · universe ${r.uni}` : ''}
                  · {r.host}{r.fromApp ? ' · known to this app' : ''}
                </span>
              </button>
            </li>
          {/each}
        </ul>
      {/if}
      <div class="find-actions">
        {#if onWifi}<button type="button" class="btn secondary small" onclick={find} disabled={finding}>Search again</button>{/if}
        <button type="button" class="btn secondary small" onclick={() => (findOpen = false)}>Close</button>
      </div>
    </div>
  {/if}

  <div class="control-row">
    <label>
      Protocol:
      <select id={idFor('netproto')} name="netproto" value={strip.chipset.toString()}
        onchange={(e) => {
          strip.chipset = parseInt(e.currentTarget.value);
          const p = NetworkProtocols.find((x) => x.chipset === strip.chipset);
          if (p && (strip.netOffset ?? 0) < p.offsetMin) strip.netOffset = p.offsetMin;
        }}>
        {#each NetworkProtocols as p}
          <option value={p.chipset.toString()}>{p.name}</option>
        {/each}
      </select>
    </label>
    <label>
      {proto.offsetLabel}:
      <input id={idFor('netoffset')} name="netoffset" type="number" min={proto.offsetMin} max="65535"
        value={strip.netOffset ?? 0} oninput={(e) => { strip.netOffset = Math.max(0, parseInt(e.currentTarget.value) || 0); }} />
    </label>
  </div>
  <details class="sub-section">
    <summary>Port</summary>
    <div class="control-row">
      <label>
        Port:
        <input id={idFor('netport')} name="netport" type="number" min="0" max="65535"
          placeholder={`standard (${proto.port})`} value={strip.netPort ? strip.netPort : ''}
          oninput={(e) => { strip.netPort = parseInt(e.currentTarget.value) || 0; }} />
      </label>
    </div>
  </details>

  <div class="shape-copy">
    <button type="button" class="btn secondary small" onclick={copyShape} disabled={copying || !strip.host}>Copy shape from target</button>
    {#if shapeMsg}<span class="hint">{shapeMsg}</span>{/if}
  </div>
  {#if pickedKind === 'chromabay'}
    <p class="hint">On {strip.host}, tick <strong>{proto.name}</strong> under Settings → Connection → Realtime streaming, or it keeps playing its own pattern.</p>
  {/if}
  {#if status}<p class="status">{status}</p>{/if}
</div>

<style>
  .net-target { margin-bottom: 0.5rem; }
  .control-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 0.75rem 1rem;
    margin-bottom: 0.75rem;
    align-items: end;
  }
  .control-row label {
    display: flex;
    flex-direction: column;
    gap: 0.25rem;
    min-width: 0;
    font-size: 0.85rem;
  }
  .control-row label.full { grid-column: 1 / -1; }
  .control-row input,
  .control-row select {
    width: 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 0.45rem 0.55rem;
    border: 1px solid rgba(255, 255, 255, 0.25);
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.25);
    color: white;
    font-size: 0.9rem;
  }
  .host-row { display: flex; gap: 0.5rem; align-items: center; }
  .host-row input { flex: 1; }
  .find-panel {
    margin: -0.25rem 0 0.75rem;
    padding: 0.6rem;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.2);
  }
  .found { list-style: none; margin: 0 0 0.5rem; padding: 0; }
  .found li + li { border-top: 1px solid rgba(255, 255, 255, 0.08); }
  .found button {
    width: 100%;
    text-align: left;
    background: none;
    border: none;
    color: white;
    padding: 0.5rem 0.25rem;
    cursor: pointer;
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
  }
  .found button:hover { background: rgba(255, 255, 255, 0.06); }
  .found .name { font-weight: 600; font-size: 0.9rem; }
  .found .meta { font-size: 0.75rem; opacity: 0.75; }
  .find-actions, .shape-copy { display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap; margin-bottom: 0.75rem; }
  .hint { font-size: 0.8rem; opacity: 0.8; margin: 0 0 0.5rem; }
  .shape-copy .hint { margin: 0; }
  .status { font-size: 0.8rem; opacity: 0.85; margin: 0 0 0.75rem; }
  .sub-section { margin-bottom: 0.75rem; }
  .sub-section summary { cursor: pointer; font-size: 0.85rem; opacity: 0.8; padding: 0.25rem 0; }
  .btn {
    padding: 0.5rem 1rem;
    border-radius: 8px;
    font-size: 0.8rem;
    font-weight: 600;
    cursor: pointer;
    background: rgba(255, 255, 255, 0.1);
    color: white;
    border: 1px solid rgba(255, 255, 255, 0.3);
    white-space: nowrap;
  }
  .btn:disabled { opacity: 0.5; cursor: not-allowed; }
</style>
