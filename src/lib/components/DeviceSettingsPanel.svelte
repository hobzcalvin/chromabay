<script lang="ts">
  // All settings for a connected device (firmware feat>=2), organized into tabs. Reads/writes
  // the COMM_CONFIG characteristic over whatever transport the device is currently on.
  // Everything applies as you change it (a small patch of just that tab's keys, a moment after
  // you stop) EXCEPT moving the device to another transport or Wi-Fi network: that reboots it
  // and drops the link, so it waits for an explicit Switch button on the Connection tab.
  import {
    RT_PROTO, RT_CAPS_LEGACY, readDeviceSettings, writeDeviceSettings, blinkPins, BLINK_PINS_FEAT,
    type DeviceSettings, type DeviceSettingsPatch, type DeviceInfo,
  } from '$lib/ble';
  import { rememberWifiDevice } from '$lib/stores/wifiDeviceStore';
  import { isWifiId } from '$lib/transport';
  import AudioSettings from './AudioSettings.svelte';
  import MotionSettings from './MotionSettings.svelte';
  import PowerSettings from './PowerSettings.svelte';
  import PasswordInput from './PasswordInput.svelte';

  // A device id is all this needs — the characteristic operations below go out over whatever
  // link that device is on, so there is nothing transport-shaped in this component.
  let { deviceId, deviceInfo }: { deviceId: string; deviceInfo: DeviceInfo | null } = $props();

  const readSettingsFn = (): Promise<DeviceSettings | null> => readDeviceSettings(deviceId);
  const writeSettingsFn = (patch: DeviceSettingsPatch): Promise<void> => writeDeviceSettings(deviceId, patch);
  const key = $derived(deviceId);

  // Wi-Fi only exists on feat>=2 firmware, so reaching a device over Wi-Fi implies supported.
  const supported = $derived(isWifiId(deviceId) || (deviceInfo?.feat ?? 1) >= 2);

  let settings = $state<DeviceSettings | null>(null);
  let loading = $state(false);
  let loadedFor = $state<string | null>(null);
  let saving = $state(false);
  let msg = $state('');
  let msgKind = $state<'ok' | 'err' | 'info'>('info');
  let tab = $state<'connection' | 'schedule' | 'audio' | 'motion' | 'power' | 'advanced'>('connection');
  // Audio input has its own endpoint (applies as you change it, with a live meter).
  const hasAudio = $derived(deviceInfo?.audio === 1);
  // Likewise the motion sensor and battery / status light (each applies as you change it).
  const hasMotion = $derived(deviceInfo?.motion === 1);
  const hasPower = $derived(deviceInfo?.power === 1);

  // Form state
  let transport = $state<'ble' | 'wifi'>('ble');
  let ssid = $state('');
  let pass = $state('');
  let fallback = $state(0);
  let sleepMin = $state(0);
  let rgbTest = $state(true);
  // Relay pin (WLED's "Relay GPIO"): null = none. Only shown when the firmware reports one.
  let relayPin = $state<number | null>(null);
  let relayInv = $state(false);
  const hasRelay = $derived(settings?.rly !== undefined);
  let rtProto = $state(0); // bitmask of RT_PROTO bits
  let rtUni = $state(0);
  let rtTimeout = $state(10);
  let rtLayout = $state(false);
  let schedEnable = $state(false);
  let schedOnStr = $state('20:00');
  let schedOffStr = $state('06:00');
  let schedDays = $state(0x7F); // bit0=Sun..bit6=Sat
  const DAY_LABELS = ['S', 'M', 'T', 'W', 'T', 'F', 'S'];
  const toggleDay = (d: number) => { schedDays ^= (1 << d); queue('schedule'); };
  const minToStr = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const strToMin = (s: string) => { const [h, m] = s.split(':').map(Number); return (((h || 0) * 60 + (m || 0)) % 1440 + 1440) % 1440; };

  // Offer exactly the protocols this firmware speaks. Older builds don't report rtcaps, so
  // they get the pair they've always had — DDP simply isn't listed until the device can do it.
  const rtCaps = $derived(settings?.rtcaps ?? RT_CAPS_LEGACY);
  const RT_OPTIONS = [
    { bit: RT_PROTO.ARTNET, label: 'Art-Net' },
    { bit: RT_PROTO.SACN, label: 'sACN (E1.31)' },
    { bit: RT_PROTO.DDP, label: 'DDP' },
  ];
  const toggleProto = (bit: number) => { rtProto ^= bit; queue('advanced'); };
  // The universe field is DMX-only; DDP addresses pixels by byte offset.
  const usesUniverse = $derived((rtProto & (RT_PROTO.ARTNET | RT_PROTO.SACN)) !== 0);

  // Blink Pins is a one-shot command, not a setting. Firmware that predates it has no such endpoint; a Wi-Fi device may not
  // have reported its level, in which case we just try.
  const canBlink = $derived(deviceInfo?.feat == null || deviceInfo.feat >= BLINK_PINS_FEAT);
  let blinkMsg = $state('');
  let blinkErr = $state(false);
  let blinkTimer: ReturnType<typeof setTimeout> | undefined;
  async function doBlink() {
    clearTimeout(blinkTimer);
    blinkErr = false;
    blinkMsg = 'Blinking…';
    try {
      await blinkPins(deviceId);
      blinkTimer = setTimeout(() => (blinkMsg = ''), 10000); // a repeat click restarts the device's 10 s too
    } catch (e: any) {
      blinkErr = true;
      blinkMsg = 'Couldn’t start: ' + (e?.message ?? e);
    }
  }
  $effect(() => () => clearTimeout(blinkTimer));

  const activeMode = $derived(settings?.mode_active ?? deviceInfo?.mode ?? (isWifiId(deviceId) ? 'wifi' : 'ble'));

  function applySnapshot(s: DeviceSettings) {
    ssid = s.ssid || '';
    fallback = s.fallback ?? 0;
    sleepMin = s.sleep ?? 0;
    rgbTest = (s.rgbtest ?? 1) === 1;
    relayPin = s.rly != null && s.rly >= 0 ? s.rly : null;
    relayInv = (s.rlyinv ?? 0) === 1;
    rtProto = s.rtproto ?? 0;
    rtUni = s.rtuni ?? 0;
    rtTimeout = s.rtto ?? 10;
    rtLayout = (s.rtlayout ?? 0) === 1;
    schedEnable = (s.sen ?? 0) === 1;
    if (s.son != null) schedOnStr = minToStr(s.son);
    if (s.sof != null) schedOffStr = minToStr(s.sof);
    if (s.sdw != null) schedDays = s.sdw;
    transport = s.mode_active ?? deviceInfo?.mode ?? (isWifiId(deviceId) ? 'wifi' : 'ble');
  }

  async function load() {
    // `loadedFor` is claimed BEFORE the await, and on failure as well as success. Both
    // matter: the effect below reads `loading` through this function, so writing it
    // re-triggers the effect, and a read that failed never set `loadedFor` — so a
    // disconnected device looped forever. It shipped 37,255 identical log lines to Sentry
    // in a day before Logs made it visible, and each one was a real BLE read attempt.
    //
    // Claiming the key on failure means we do not retry until the device id changes. That
    // is the right trade: a device that cannot answer now will not answer on the next tick
    // either, and the panel reloads when you reopen it.
    if (!supported || loading || loadedFor === key) return;
    loadedFor = key;
    loading = true;
    try {
      const s = await readSettingsFn();
      settings = s;
      if (s) applySnapshot(s);
    } finally {
      loading = false;
    }
  }
  $effect(() => { if (supported && deviceId) load(); });

  function setMsg(text: string, kind: 'ok' | 'err' | 'info' = 'info') { msg = text; msgKind = kind; }

  // ---- Apply-as-you-change: Schedule and Advanced ----------------------------------------
  // Each tab sends only its own keys, ~600 ms after the last change (typing a number, dragging
  // through a time), so the device writes flash once rather than per keystroke. The firmware
  // treats every key as optional and only reboots for mode / Wi-Fi credentials, which these
  // never carry.
  type Group = 'schedule' | 'advanced' | 'fallback';
  const pending = new Set<Group>();
  let applyTimer: ReturnType<typeof setTimeout> | undefined;
  let applying = false;
  function queue(g: Group) {
    pending.add(g);
    clearTimeout(applyTimer);
    applyTimer = setTimeout(flush, 600);
  }
  $effect(() => () => clearTimeout(applyTimer));

  function patchFor(g: Group): DeviceSettingsPatch | string {
    if (g === 'schedule') {
      return { sen: schedEnable, son: strToMin(schedOnStr), sof: strToMin(schedOffStr),
               sdw: schedDays & 0x7F, tz: -new Date().getTimezoneOffset() };
    }
    if (g === 'fallback') return { fallback };
    const patch: DeviceSettingsPatch = {
      sleep: Math.max(0, Math.floor(Number(sleepMin) || 0)),
      rgbtest: rgbTest,
      rtproto: rtProto & rtCaps, rtuni: Math.max(0, Math.floor(Number(rtUni) || 0)),
      rtto: Math.max(1, Math.floor(Number(rtTimeout) || 1)), rtlayout: rtLayout,
    };
    if (hasRelay) {
      // A cleared number input binds null (or '' in some browsers): both mean none.
      const p = relayPin == null || (relayPin as unknown) === '' ? -1 : Number(relayPin);
      if (!Number.isInteger(p) || p < -1 || p > 48) return 'Relay pin must be a GPIO number from 0 to 48, or blank for none.';
      patch.rly = p;
      patch.rlyinv = relayInv;
    }
    return patch;
  }

  async function flush() {
    if (applying) { applyTimer = setTimeout(flush, 300); return; }
    if (!pending.size) return;
    const groups = [...pending];
    pending.clear();
    const patch: DeviceSettingsPatch = {};
    for (const g of groups) {
      const p = patchFor(g);
      if (typeof p === 'string') { setMsg(p, 'err'); continue; }
      Object.assign(patch, p);
    }
    if (!Object.keys(patch).length) return;
    applying = true;
    setMsg('Saving…', 'info');
    try {
      await writeSettingsFn(patch);
      setMsg('Saved ✓', 'ok');
      const s2 = await readSettingsFn().catch(() => null); // refresh clock / ip
      if (s2) settings = s2;
    } catch (e: any) {
      setMsg('Couldn’t save: ' + (e?.message ?? e), 'err');
    } finally {
      applying = false;
    }
  }

  // ---- Connection: the one thing that waits for a button --------------------------------
  // Changing transport, or the Wi-Fi network/password while on Wi-Fi, reboots the device.
  const ssidChanged = $derived(ssid.trim() !== (settings?.ssid ?? ''));
  const needsSwitch = $derived(transport !== activeMode || (transport === 'wifi' && (ssidChanged || !!pass)));
  const switchLabel = $derived(transport !== activeMode
    ? (transport === 'wifi' ? 'Switch to Wi-Fi' : 'Switch to Bluetooth')
    : 'Join this network');

  async function commitConnection() {
    if (saving) return;
    if (transport === 'wifi' && !ssid.trim()) {
      setMsg('Enter a Wi-Fi network name to use Wi-Fi.', 'err');
      return;
    }
    const patch: DeviceSettingsPatch = { mode: transport, ssid: ssid.trim(), fallback };
    if (pass) patch.pass = pass; // password left blank = unchanged

    const dest = transport === 'wifi' ? 'Wi-Fi' : 'Bluetooth';
    saving = true;
    setMsg(`Restarting on ${dest}…`, 'info');
    try {
      await writeSettingsFn(patch);
    } catch {
      // A dropped link right after the write is expected — the device rebooted.
    } finally {
      saving = false;
    }
    if (transport === 'wifi' && deviceInfo?.name) rememberWifiDevice(deviceInfo.name);
    setMsg(transport === 'wifi'
      ? 'Restarting on Wi-Fi — it will show up under Found in a moment.'
      : 'Restarting on Bluetooth — reconnect from the device list.', 'ok');
  }
</script>

<div class="settings-section">
  {#if !supported}
    <p class="hint">Update this device's firmware to unlock Wi-Fi, the sleep timer, the on/off schedule, and streaming.</p>
  {:else if loading && !settings}
    <p class="hint">Reading settings…</p>
  {:else}
    <div class="tabs" role="tablist">
      <button role="tab" class:active={tab === 'connection'} aria-selected={tab === 'connection'} onclick={() => (tab = 'connection')}>Connection</button>
      <button role="tab" class:active={tab === 'schedule'} aria-selected={tab === 'schedule'} onclick={() => (tab = 'schedule')}>Schedule</button>
      {#if hasAudio}
        <button role="tab" class:active={tab === 'audio'} aria-selected={tab === 'audio'} onclick={() => (tab = 'audio')}>Audio</button>
      {/if}
      {#if hasMotion}
        <button role="tab" class:active={tab === 'motion'} aria-selected={tab === 'motion'} onclick={() => (tab = 'motion')}>Motion</button>
      {/if}
      {#if hasPower}
        <button role="tab" class:active={tab === 'power'} aria-selected={tab === 'power'} onclick={() => (tab = 'power')}>Power</button>
      {/if}
      <button role="tab" class:active={tab === 'advanced'} aria-selected={tab === 'advanced'} onclick={() => (tab = 'advanced')}>Advanced</button>
    </div>

    <div class="tab-body">
      {#if tab === 'connection'}
        <div class="field">
          <span class="lbl">Connect over</span>
          <div class="seg" role="group" aria-label="Transport">
            <button type="button" class:on={transport === 'ble'} aria-pressed={transport === 'ble'} onclick={() => (transport = 'ble')}>Bluetooth</button>
            <button type="button" class:on={transport === 'wifi'} aria-pressed={transport === 'wifi'} onclick={() => (transport = 'wifi')}>Wi-Fi</button>
          </div>
        </div>
        <p class="hint">
          Now on <strong>{activeMode === 'wifi' ? `Wi-Fi${settings?.ip ? ` · ${settings.ip}` : ''}` : 'Bluetooth'}</strong>.
          {#if needsSwitch}The device restarts to make this change, so the current connection will drop.{/if}
        </p>

        {#if transport === 'wifi'}
          <label class="field">
            <span>Wi-Fi network</span>
            <input type="text" bind:value={ssid} placeholder="SSID" autocomplete="off" />
          </label>
          <label class="field">
            <span>Password</span>
            <PasswordInput bind:value={pass} placeholder={settings?.hasPass ? '•••••• (unchanged)' : ''} autocomplete="off" />
          </label>
          <label class="field row">
            <span>If Wi-Fi fails</span>
            <select bind:value={fallback} onchange={() => { if (!needsSwitch) queue('fallback'); }}>
              <option value={0}>Return to Bluetooth</option>
              <option value={1}>Start own hotspot</option>
            </select>
          </label>
        {/if}
        {#if needsSwitch}
          <div class="save-bar">
            <button class="btn primary" disabled={saving} onclick={commitConnection}>{saving ? 'Switching…' : switchLabel}</button>
            <button class="btn" disabled={saving} onclick={() => { if (settings) applySnapshot(settings); pass = ''; msg = ''; }}>Cancel</button>
          </div>
        {/if}
      {:else if tab === 'schedule'}
        <label class="field check">
          <input type="checkbox" bind:checked={schedEnable} onchange={() => queue('schedule')} />
          <span>Turn the lights on/off automatically</span>
        </label>
        {#if schedEnable}
          <label class="field row">
            <span>Turn on at</span>
            <input type="time" bind:value={schedOnStr} onchange={() => queue('schedule')} />
          </label>
          <label class="field row">
            <span>Turn off at</span>
            <input type="time" bind:value={schedOffStr} onchange={() => queue('schedule')} />
          </label>
          <div class="field row">
            <span>On these days</span>
            <div class="seg" role="group" aria-label="Days of week">
              {#each DAY_LABELS as label, d}
                <button type="button" class="sq" class:on={(schedDays >> d) & 1}
                  aria-pressed={((schedDays >> d) & 1) === 1} onclick={() => toggleDay(d)}>{label}</button>
              {/each}
            </div>
          </div>
          {#if settings && settings.clk === 0}
            <p class="hint warn">This device doesn't know the time yet, so the schedule can't run. It learns the time from the app on connect, or from the internet on Wi-Fi.</p>
          {/if}
          <p class="hint">Uses your phone's time zone. On power loss it forgets the time and the schedule pauses until the app connects (or automatically on Wi-Fi). "Off" means brightness 0 — turn brightness up any time to override until the next scheduled change.</p>
        {/if}
      {:else if tab === 'audio'}
        <AudioSettings {deviceId} chip={deviceInfo?.chip} />
      {:else if tab === 'motion'}
        <MotionSettings {deviceId} chip={deviceInfo?.chip} />
      {:else if tab === 'power'}
        <PowerSettings {deviceId} chip={deviceInfo?.chip} />
      {:else}
        <label class="field row">
          <span>Sleep after (min, 0 = never)</span>
          <input type="number" min="0" max="1440" bind:value={sleepMin} oninput={() => queue('advanced')} />
        </label>
        <label class="field check">
          <input type="checkbox" bind:checked={rgbTest} onchange={() => queue('advanced')} />
          <span>Startup R/G/B test flash</span>
        </label>
        {#if hasRelay}
          <label class="field row">
            <span>Relay pin (blank = none)</span>
            <input type="number" min="0" max="48" placeholder="none" bind:value={relayPin} oninput={() => queue('advanced')} />
          </label>
          <label class="field check">
            <input type="checkbox" bind:checked={relayInv} onchange={() => queue('advanced')} />
            <span>Invert relay (active low)</span>
          </label>
          <p class="hint">Switched on while the LEDs are on and off when they're off or asleep, like WLED's relay. Use it for an LED power switch or a relay on the supply.</p>
        {/if}

        <div class="field row"><span class="lbl">Realtime streaming</span></div>
        {#if transport === 'ble'}
          <p class="hint">Art-Net, sACN and DDP arrive over Wi-Fi, so they do nothing while this device is on Bluetooth. Switch it to Wi-Fi under Connection to set them up. (Settings already chosen are kept.)</p>
        {/if}
        <fieldset class="rt" disabled={transport === 'ble'}>
        {#each RT_OPTIONS as opt (opt.bit)}
          {#if rtCaps & opt.bit}
            <label class="field check">
              <input type="checkbox" checked={(rtProto & opt.bit) !== 0} onchange={() => toggleProto(opt.bit)} />
              <span>{opt.label}</span>
            </label>
          {/if}
        {/each}
        {#if rtProto === 0 && transport !== 'ble'}
          <p class="hint">Off — the device shows its own patterns. Tick a protocol to let a lighting controller drive the pixels live.</p>
        {:else if rtProto !== 0}
          {#if usesUniverse}
            <label class="field row">
              <span>Start universe</span>
              <input type="number" min="0" max="63999" bind:value={rtUni} oninput={() => queue('advanced')} />
            </label>
          {/if}
          <label class="field row">
            <span>Revert after (s)</span>
            <input type="number" min="1" max="120" bind:value={rtTimeout} oninput={() => queue('advanced')} />
          </label>
          <label class="field row">
            <span>Pixel mapping</span>
            <select bind:value={rtLayout} onchange={() => queue('advanced')}>
              <option value={false}>True pixels (physical order)</option>
              <option value={true}>Custom layout (reorder/skip)</option>
            </select>
          </label>
          <p class="hint">Stream to this device's IP{settings?.ip ? ` (${settings.ip})` : ''}{usesUniverse ? '' : ' on UDP 4048'}. Takes over live and returns to the pattern {rtTimeout}s after the stream stops. Wi-Fi only.</p>
        {/if}
        </fieldset>

        <div class="field check">
          <button type="button" class="btn" disabled={!canBlink} onclick={doBlink}>Blink Pins</button>
          {#if blinkMsg}<span class="msg {blinkErr ? 'err' : 'info'}">{blinkMsg}</span>{/if}
        </div>
        <p class="hint">
          {#if canBlink}Each data/clock pin on the device will toggle on and off once a second for 10 seconds.
          {:else}Update this device's firmware to use Blink Pins.{/if}
        </p>
      {/if}
    </div>

    {#if msg && (tab === 'connection' || tab === 'schedule' || tab === 'advanced')}
      <span class="msg {msgKind}">{msg}</span>
    {/if}
  {/if}
</div>

<style>
  .settings-section { display: flex; flex-direction: column; gap: 0.6rem; }

  /* Tabs */
  .tabs { display: flex; gap: 0.25rem; border-bottom: 1px solid rgba(255,255,255,0.12); overflow-x: auto; scrollbar-width: none; }
  .tabs button {
    flex: 1 0 auto; padding: 0.5rem 0.4rem; background: none; border: none; color: rgba(255,255,255,0.6);
    font-size: 0.85rem; font-weight: 600; cursor: pointer; border-bottom: 2px solid transparent;
  }
  .tabs button.active { color: #fff; border-bottom-color: #4f8cff; }

  .tab-body { display: flex; flex-direction: column; gap: 0.6rem; min-height: 3rem; }

  /* Fields */
  .field { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; }
  .field.row { flex-direction: row; align-items: center; justify-content: space-between; gap: 0.6rem; }
  .field.check { flex-direction: row; align-items: center; gap: 0.5rem; }
  .field > span, .lbl { opacity: 0.8; }
  .lbl { font-size: 0.85rem; }
  input[type=text], input[type=number], input[type=time], select, .field :global(.pw-input) {
    padding: 0.4rem 0.55rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.06); color: inherit; font-size: 0.9rem;
  }
  input[type=number] { max-width: 6rem; }

  /* Segmented control — shared by the transport radio and the day toggles */
  .seg { display: inline-flex; }
  .seg button {
    padding: 0.4rem 0.9rem; border: 1px solid rgba(255,255,255,0.25); border-left-width: 0;
    background: rgba(255,255,255,0.06); color: #fff; font-size: 0.85rem; font-weight: 600; cursor: pointer;
  }
  .seg button.sq { width: 2rem; padding: 0.4rem 0; text-align: center; }
  .seg button:first-child { border-left-width: 1px; border-radius: 8px 0 0 8px; }
  .seg button:last-child { border-radius: 0 8px 8px 0; }
  .seg button.on { background: #4f8cff; border-color: #4f8cff; }
  .seg button.on + button { border-left-color: #4f8cff; }

  /* One button style */
  .btn {
    padding: 0.5rem 1.4rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.9rem; font-weight: 600; cursor: pointer;
  }
  .btn.primary { background: #4f8cff; border-color: #4f8cff; }
  .btn:disabled { opacity: 0.55; cursor: default; }

  .save-bar { display: flex; align-items: center; gap: 0.75rem; border-top: 1px solid rgba(255,255,255,0.12); padding-top: 0.6rem; }
  .msg { font-size: 0.82rem; }
  .msg.ok { color: #86efac; }
  .msg.err { color: #fca5a5; }
  .msg.info { opacity: 0.85; }

  .hint { font-size: 0.82rem; opacity: 0.7; margin: 0; }
  fieldset.rt { border: 0; margin: 0; padding: 0; min-width: 0; display: contents; }
  fieldset.rt:disabled { display: block; opacity: 0.45; }
  .hint.warn { color: #fca5a5; opacity: 0.95; }
</style>
