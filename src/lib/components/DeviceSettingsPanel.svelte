<script lang="ts">
  // Every setting for a connected device, in tabs: LEDs, Connection, Behavior, Hardware
  // (+ Audio / Motion on boards that have them). Firmware is the last section of Hardware;
  // bumping `showFirmware` opens that tab and scrolls to it (the card's Upgrade button). The device page passes in the parts
  // it owns (LED config, name, buttons, firmware update) as snippets; the rest reads/writes
  // the COMM_CONFIG characteristic (firmware feat>=2) over whatever link the device is on.
  // Everything applies as you change it (a small patch of just the changed group, a moment
  // after you stop; saveIndicator shows the spinner/check on the control) EXCEPT moving the
  // device to another transport or WiFi network: that reboots it and drops the link, so it
  // waits for an explicit Switch button on the Connection tab.
  import { tick, type Snippet } from 'svelte';
  import { saveStart, saveDone, saveFail, showProblem, lastTouched, type SaveToken } from '$lib/saveIndicator';
  import {
    RT_PROTO, RT_CAPS_LEGACY, readDeviceSettings, writeDeviceSettings, blinkPins, BLINK_PINS_FEAT, BUTTONS_FEAT,
    type DeviceSettings, type DeviceSettingsPatch, type DeviceInfo,
  } from '$lib/ble';
  import { rememberWifiDevice } from '$lib/stores/wifiDeviceStore';
  import { isWifiId } from '$lib/transport';
  import AudioSettings from './AudioSettings.svelte';
  import MotionSettings from './MotionSettings.svelte';
  import PowerSettings from './PowerSettings.svelte';
  import PasswordInput from './PasswordInput.svelte';
  import { ssidAvailable, ssidPermission, currentSsid } from '$lib/wifiSsid';

  // A device id is all this needs — the characteristic operations below go out over whatever
  // link that device is on, so there is nothing transport-shaped in this component.
  let { deviceId, deviceInfo, leds, nameField, buttonPinField, buttons, firmware, showFirmware = 0 }: {
    deviceId: string; deviceInfo: DeviceInfo | null;
    leds: Snippet; nameField: Snippet; buttonPinField: Snippet; buttons: Snippet; firmware: Snippet;
    /** Increment to jump to the Firmware section (Hardware tab). */
    showFirmware?: number;
  } = $props();

  const readSettingsFn = (): Promise<DeviceSettings | null> => readDeviceSettings(deviceId);
  const writeSettingsFn = (patch: DeviceSettingsPatch): Promise<void> => writeDeviceSettings(deviceId, patch);
  const key = $derived(deviceId);

  // WiFi only exists on feat>=2 firmware, so reaching a device over WiFi implies supported.
  const supported = $derived(isWifiId(deviceId) || (deviceInfo?.feat ?? 1) >= 2);

  let settings = $state<DeviceSettings | null>(null);
  let loading = $state(false);
  let loadedFor = $state<string | null>(null);
  let saving = $state(false);
  let msg = $state('');
  let msgKind = $state<'ok' | 'err' | 'info'>('info');
  type Tab = 'leds' | 'connection' | 'behavior' | 'hardware' | 'audio' | 'motion';
  let tab = $state<Tab>('leds');
  let fwEl = $state<HTMLElement | null>(null);
  let seenJump = 0;
  $effect(() => {
    if (!showFirmware || showFirmware === seenJump) return;
    seenJump = showFirmware;
    tab = 'hardware';
    // Again once the Power section above has read the device and grown, or it pushes
    // Firmware back down out of view.
    const go = () => fwEl?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    tick().then(go);
    setTimeout(go, 600);
  });
  // Audio input has its own endpoint (applies as you change it, with a live meter).
  const hasAudio = $derived(deviceInfo?.audio === 1);
  // Likewise the motion sensor and battery / status light (each applies as you change it).
  const hasMotion = $derived(deviceInfo?.motion === 1);
  const hasPower = $derived(deviceInfo?.power === 1);
  // Any number of buttons with their own actions; before that, one button's pin.
  const manyButtons = $derived((deviceInfo?.feat ?? 1) >= BUTTONS_FEAT);
  const TABS = $derived<{ id: Tab; label: string }[]>([
    { id: 'leds', label: 'LEDs' },
    { id: 'connection', label: 'Connection' },
    { id: 'behavior', label: 'Behavior' },
    { id: 'hardware', label: 'Hardware' },
    ...(hasAudio ? [{ id: 'audio' as Tab, label: 'Audio' }] : []),
    ...(hasMotion ? [{ id: 'motion' as Tab, label: 'Motion' }] : []),
  ]);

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
  // Play together (feat>=12).
  const hasGroup = $derived(settings?.pt !== undefined);
  let ptEnable = $state(false);
  let ptGroup = $state('Home');
  let ptPrefer = $state(false);
  // Up to 24 bytes of UTF-8 (the firmware's limit), cut on a character boundary.
  function groupName(s: string): string {
    let out = '';
    for (const ch of s.trim()) {
      if (new TextEncoder().encode(out + ch).length > 24) break;
      out += ch;
    }
    return out || 'Home';
  }
  const ROLE_TEXT: Record<string, string> = {
    solo: 'Looking for others in the group…',
    leader: 'Rendering for the group.',
    follower: 'Showing the group’s picture.',
  };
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
  const toggleProto = (bit: number) => { rtProto ^= bit; queue('stream'); };
  // The universe field is DMX-only; DDP addresses pixels by byte offset.
  const usesUniverse = $derived((rtProto & (RT_PROTO.ARTNET | RT_PROTO.SACN)) !== 0);

  // Blink Pins is a one-shot command, not a setting. Firmware that predates it has no such endpoint; a WiFi device may not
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
  // What the device is set to, which can differ from what it is on: set to WiFi but couldn't
  // join at boot, so it fell back to Bluetooth for now. The setting stays WiFi and the
  // device keeps trying the network in the background, rebooting into WiFi once it answers.
  const savedMode = $derived(settings?.mode ?? activeMode);
  const wifiFellBack = $derived(savedMode === 'wifi' && activeMode === 'ble');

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
    ptEnable = (s.pt ?? 0) === 1;
    ptGroup = s.ptgrp || 'Home';
    ptPrefer = (s.ptpref ?? 0) === 1;
    schedEnable = (s.sen ?? 0) === 1;
    if (s.son != null) schedOnStr = minToStr(s.son);
    if (s.sof != null) schedOffStr = minToStr(s.sof);
    if (s.sdw != null) schedDays = s.sdw;
    // The saved setting, not the link it happens to be on: a device that fell back to
    // Bluetooth is still set to WiFi, and shows the network it is trying to join.
    transport = s.mode ?? s.mode_active ?? deviceInfo?.mode ?? (isWifiId(deviceId) ? 'wifi' : 'ble');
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
  // treats every key as optional and only reboots for mode / WiFi credentials, which these
  // never carry.
  type Group = 'schedule' | 'behavior' | 'relay' | 'stream' | 'fallback' | 'group';
  const pending = new Set<Group>();
  let applyTimer: ReturnType<typeof setTimeout> | undefined;
  let applying = false;
  let saveTok: SaveToken = 0;
  let saveAnchor: Element | null = null;
  function queue(g: Group) {
    pending.add(g);
    saveAnchor = lastTouched();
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
    if (g === 'group') return { pt: ptEnable, ptgrp: groupName(ptGroup), ptpref: ptPrefer };
    if (g === 'behavior') return { sleep: Math.max(0, Math.floor(Number(sleepMin) || 0)), rgbtest: rgbTest };
    if (g === 'stream') {
      return { rtproto: rtProto & rtCaps, rtuni: Math.max(0, Math.floor(Number(rtUni) || 0)),
               rtto: Math.max(1, Math.floor(Number(rtTimeout) || 1)), rtlayout: rtLayout };
    }
    // relay. A cleared number input binds null (or '' in some browsers): both mean none.
    const p = relayPin == null || (relayPin as unknown) === '' ? -1 : Number(relayPin);
    if (!Number.isInteger(p) || p < -1 || p > 48) return 'Relay pin must be 0–48, or blank for none.';
    return { rly: p, rlyinv: relayInv };
  }

  async function flush() {
    if (applying) { applyTimer = setTimeout(flush, 300); return; }
    if (!pending.size) return;
    const groups = [...pending];
    pending.clear();
    const patch: DeviceSettingsPatch = {};
    for (const g of groups) {
      const p = patchFor(g);
      if (typeof p === 'string') { showProblem(p, saveAnchor); continue; }
      Object.assign(patch, p);
    }
    if (!Object.keys(patch).length) return;
    applying = true;
    const tok = (saveTok = saveStart(saveAnchor));
    try {
      await writeSettingsFn(patch);
      saveDone(tok);
      const s2 = await readSettingsFn().catch(() => null); // refresh clock / ip
      if (s2) settings = s2;
    } catch (e: any) {
      saveFail(tok, 'Couldn’t save: ' + (e?.message ?? e));
    } finally {
      applying = false;
    }
  }

  // ---- The phone's WiFi network name, offered for the WiFi network field --------------
  // Only in the app (a browser can't read it), and only once the user taps the field with
  // WiFi chosen: reading it needs location permission, so that's when we ask, saying why.
  // Empty field: filled in. Something else typed: offered as a one-tap suggestion.
  let ssidTried = false;
  let ssidAsking = $state(false);
  let phoneSsid = $state<string | null>(null);
  async function offerPhoneSsid() {
    if (ssidTried || !ssidAvailable()) return;
    ssidTried = true;
    const perm = await ssidPermission();
    if (perm === 'denied') return;
    ssidAsking = perm === 'prompt';
    const name = await currentSsid();
    ssidAsking = false;
    if (!name) return;
    if (!ssid.trim()) ssid = name;
    else if (ssid.trim() !== name) phoneSsid = name;
  }

  // ---- Connection: the one thing that waits for a button --------------------------------
  // Changing transport, or the WiFi network/password while on WiFi, reboots the device.
  // Compared with the SAVED mode: the firmware only reboots when the setting changes, so
  // "switch to WiFi" on a device already set to WiFi (but fallen back to Bluetooth) would
  // write nothing new and do nothing. There, only a new network or password is a change;
  // choosing Bluetooth makes it stop trying WiFi.
  const ssidChanged = $derived(ssid.trim() !== (settings?.ssid ?? ''));
  const needsSwitch = $derived(transport !== savedMode || (transport === 'wifi' && (ssidChanged || !!pass)));
  const switchLabel = $derived(transport !== savedMode
    ? (transport === 'wifi' ? 'Switch to WiFi' : wifiFellBack ? 'Stay on Bluetooth' : 'Switch to Bluetooth')
    : 'Join this network');

  // A promise that gives up: a write to a device that is rebooting under it can leave the
  // link's own write waiting forever, which left "Restarting on WiFi…" on screen for good.
  function within<T>(p: Promise<T>, ms: number): Promise<T> {
    return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
  }
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let switchRun = 0;
  let alive = true;
  $effect(() => () => { alive = false; });

  async function commitConnection() {
    if (saving) return;
    if (transport === 'wifi' && !ssid.trim()) {
      setMsg('Enter a WiFi network name to use WiFi.', 'err');
      return;
    }
    const patch: DeviceSettingsPatch = { mode: transport, ssid: ssid.trim(), fallback };
    if (pass) patch.pass = pass; // password left blank = unchanged

    const want = transport;
    const wantSsid = ssid.trim();
    const dest = want === 'wifi' ? 'WiFi' : 'Bluetooth';
    const run = ++switchRun;
    saving = true;
    setMsg(`Restarting on ${dest}…`, 'info');
    try {
      await within(writeSettingsFn(patch), 8000);
    } catch {
      // A dropped link (or no answer) right after the write is expected — the device rebooted.
    }
    if (want === 'wifi' && deviceInfo?.name) rememberWifiDevice(deviceInfo.name);
    setMsg(want === 'wifi'
      ? 'Restarting on WiFi — it will show up under Found in a moment.'
      : 'Restarting on Bluetooth — reconnect from the device list.', 'info');

    // Once the device has rebooted, this panel only still exists if it is reachable on the
    // same link (it never restarted, or it couldn't join WiFi and came back on Bluetooth).
    // Ask it how it went, and stop waiting after a minute either way.
    const t0 = Date.now();
    let verdict: 'ok' | 'fellBack' | 'unchanged' | null = null;
    await sleep(6000);
    while (alive && run === switchRun && Date.now() - t0 < 60000) {
      let s: DeviceSettings | null = null;
      try { s = await within(readSettingsFn(), 5000); } catch { /* still restarting */ }
      if (s) {
        const on = s.mode_active ?? s.mode;
        if (on === want && (want === 'ble' || (s.ssid ?? '') === wantSsid)) { verdict = 'ok'; settings = s; break; }
        if (want === 'wifi' && s.mode === 'wifi' && on === 'ble') { verdict = 'fellBack'; settings = s; break; }
        // Readable on the old link well after a reboot should have finished: it didn't take.
        if (Date.now() - t0 > 30000) { verdict = 'unchanged'; settings = s; break; }
      }
      await sleep(3000);
    }
    if (!alive || run !== switchRun) return;
    saving = false;
    if (settings && verdict) applySnapshot(settings);
    if (verdict === 'ok') { pass = ''; setMsg(`On ${dest} now.`, 'ok'); }
    else if (verdict === 'fellBack') setMsg(`It couldn't join "${wantSsid}", so it's back on Bluetooth. Check the network name and password and try again.`, 'err');
    else if (verdict === 'unchanged') setMsg(`It didn't switch to ${dest}. Try again.`, 'err');
    else setMsg(want === 'wifi'
      ? `No answer after a minute. If it doesn't show up under Found, it couldn't join "${wantSsid}" and is back on Bluetooth (unless it was set to start its own hotspot): reconnect from the device list.`
      : 'No answer after a minute. Reconnect from the device list.', 'err');
  }
</script>

<div class="settings-section">
  <div class="tabs" role="tablist">
    {#each TABS as t (t.id)}
      <button role="tab" class:active={tab === t.id} aria-selected={tab === t.id} onclick={() => (tab = t.id)}>{t.label}</button>
    {/each}
  </div>

  <div class="tab-body">
    {#if tab === 'leds'}
      {@render leds()}
      <div class="field check">
        <button type="button" class="btn" disabled={!canBlink} onclick={doBlink}>Blink Pins</button>
        {#if blinkMsg}<span class="msg {blinkErr ? 'err' : 'info'}">{blinkMsg}</span>{/if}
      </div>
      <p class="hint">
        {#if canBlink}Each data/clock pin on the device toggles on and off once a second for 10 seconds, to find which pin is which.
        {:else}Update this device's firmware to use Blink Pins.{/if}
      </p>

    {:else if tab === 'connection'}
      {@render nameField()}
      {#if !supported}
        <p class="hint">Update this device's firmware to unlock WiFi and streaming.</p>
      {:else if loading && !settings}
        <p class="hint">Reading settings…</p>
      {:else}
        <div class="field">
          <span class="lbl">Connect over</span>
          <div class="seg" role="group" aria-label="Transport">
            <button type="button" class:on={transport === 'ble'} aria-pressed={transport === 'ble'} onclick={() => (transport = 'ble')}>Bluetooth</button>
            <button type="button" class:on={transport === 'wifi'} aria-pressed={transport === 'wifi'} onclick={() => (transport = 'wifi')}>WiFi</button>
          </div>
        </div>
        <p class="hint">
          Now on <strong>{activeMode === 'wifi' ? `WiFi${settings?.ip ? ` · ${settings.ip}` : ''}` : 'Bluetooth'}</strong>.
          {#if needsSwitch}The device restarts to make this change, so the current connection will drop.{/if}
        </p>
        {#if wifiFellBack}
          <p class="hint warn">
            Set to WiFi, but it couldn't join <strong class="sentry-mask">{settings?.ssid || 'the network'}</strong> when it started, so it's on Bluetooth for now.
            It keeps trying in the background and moves back to WiFi by itself once the network answers.
            If the network name or password is wrong, fix it below.
          </p>
        {/if}

        {#if transport === 'wifi'}
          <label class="field">
            <span>WiFi network</span>
            <!-- Not a site login: keep browsers and password managers from offering to save
                 the network name as a username (see PasswordInput's `noSave`). -->
            <input type="text" bind:value={ssid} placeholder="SSID" name="wifi-ssid" autocomplete="off"
              autocapitalize="none" autocorrect="off" spellcheck={false}
              data-1p-ignore data-lpignore="true" data-bwignore data-form-type="other"
              onfocus={offerPhoneSsid} />
          </label>
          {#if ssidAsking}
            <p class="hint">To fill in the network your phone is on, ChromaBay needs to read its name, which your phone counts as location. That name is all it reads; it doesn't use or keep your location.</p>
          {:else if phoneSsid && phoneSsid !== ssid.trim()}
            <!-- sentry-mask, here and on the messages below: the network's name stays out of replays. -->
            <button type="button" class="link-btn sentry-mask" onclick={() => { ssid = phoneSsid!; phoneSsid = null; }}>
              Use “{phoneSsid}” (your phone's network)
            </button>
          {/if}
          <label class="field">
            <span>Password</span>
            <PasswordInput noSave bind:value={pass} placeholder={settings?.hasPass ? '•••••• (unchanged)' : ''} />
          </label>
          <label class="field row">
            <span>If WiFi fails</span>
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
        {#if msg}<span class="msg {msgKind} sentry-mask">{msg}</span>{/if}

        <h5 class="sub">Realtime streaming</h5>
        {#if activeMode === 'ble'}
          <p class="hint">Requires WiFi.</p>
        {/if}
        <fieldset class="rt" disabled={activeMode === 'ble'}>
        {#each RT_OPTIONS as opt (opt.bit)}
          {#if rtCaps & opt.bit}
            <label class="field check">
              <input type="checkbox" checked={(rtProto & opt.bit) !== 0} onchange={() => toggleProto(opt.bit)} />
              <span>{opt.label}</span>
            </label>
          {/if}
        {/each}
        {#if rtProto === 0 && activeMode !== 'ble'}
          <p class="hint">Off — the device shows its own patterns. Tick a protocol to let a lighting controller drive the pixels live.</p>
        {:else if rtProto !== 0}
          {#if usesUniverse}
            <label class="field row">
              <span>Start universe</span>
              <input type="number" min="0" max="63999" bind:value={rtUni} oninput={() => queue('stream')} />
            </label>
          {/if}
          <label class="field row">
            <span>Revert after (s)</span>
            <input type="number" min="1" max="120" bind:value={rtTimeout} oninput={() => queue('stream')} />
          </label>
          <label class="field row">
            <span>Pixel mapping</span>
            <select bind:value={rtLayout} onchange={() => queue('stream')}>
              <option value={false}>True pixels (physical order)</option>
              <option value={true}>Custom layout (reorder/skip)</option>
            </select>
          </label>
          <p class="hint">Stream to this device's IP{settings?.ip ? ` (${settings.ip})` : ''}{usesUniverse ? '' : ' on UDP 4048'}. Takes over live and returns to the pattern {rtTimeout}s after the stream stops.</p>
        {/if}
        </fieldset>

        {#if hasGroup}
          <h5 class="sub">Play together</h5>
          <label class="field check">
            <input type="checkbox" bind:checked={ptEnable} onchange={() => queue('group')} />
            <span>Play together with other ChromaBays on this WiFi</span>
          </label>
          {#if ptEnable}
            <label class="field row">
              <span>Group</span>
              <input type="text" maxlength="24" bind:value={ptGroup} oninput={() => queue('group')} />
            </label>
            <label class="field check">
              <input type="checkbox" bind:checked={ptPrefer} onchange={() => queue('group')} />
              <span>Prefer this device to render</span>
            </label>
            {#if activeMode === 'ble'}
              <p class="hint">Starts when the device is on WiFi.</p>
            {:else if settings?.ptrole && settings.ptrole !== 'off'}
              <p class="hint">
                {#if settings.ptrole === 'follower'}
                  Showing the picture from <strong>{settings.ptlead ?? 'the group'}</strong>.
                {:else}
                  {ROLE_TEXT[settings.ptrole] ?? ''}
                {/if}
                {#if settings.ptpeers?.length}
                  With {settings.ptpeers.map((p) => p.name || p.ip).join(', ')}.
                {/if}
              </p>
              {#if settings.ptrole === 'leader' && settings.ptstrips?.length}
                <ul class="group-strips">
                  {#each settings.ptstrips as s}
                    <li>From group: {s.from}, strip {s.strip} · {s.num} LEDs{s.nomem ? ' (too big for this leader, so it plays its own pattern)' : ''}</li>
                  {/each}
                </ul>
              {/if}
            {/if}
            <p class="hint">Devices with the same group name find each other on this network. The strongest one (or the one you prefer) plays the pattern for all of them, so they stay in step at one brightness. Every device lays its LEDs out in the same space, so a matrix on one device and a matrix the same size on another show the same picture.</p>
          {/if}
        {/if}
      {/if}

    {:else if tab === 'behavior'}
      {#if !supported}
        <p class="hint">Update this device's firmware to unlock the on/off schedule, the sleep timer and the startup test.</p>
      {:else if loading && !settings}
        <p class="hint">Reading settings…</p>
      {:else}
        <h5 class="sub first">Schedule</h5>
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
            <p class="hint warn">This device doesn't know the time yet, so the schedule can't run. It learns the time from the app on connect, or from the internet on WiFi.</p>
          {/if}
          <p class="hint">Uses your phone's time zone. On power loss it forgets the time and the schedule pauses until the app connects (or automatically on WiFi). "Off" means brightness 0 — turn brightness up any time to override until the next scheduled change.</p>
        {/if}

        <h5 class="sub">Sleep and startup</h5>
        <label class="field row">
          <span>Sleep after (min, 0 = never)</span>
          <input type="number" min="0" max="1440" bind:value={sleepMin} oninput={() => queue('behavior')} />
        </label>
        <label class="field check">
          <input type="checkbox" bind:checked={rgbTest} onchange={() => queue('behavior')} />
          <span>Startup R/G/B test flash</span>
        </label>
      {/if}

    {:else if tab === 'hardware'}
      {#if manyButtons}
        <h5 class="sub first">Buttons</h5>
        {@render buttons()}
        {#if supported && hasRelay}<h5 class="sub">Relay</h5>{/if}
      {/if}
      <div class="pin-grid">
        {#if !manyButtons}{@render buttonPinField()}{/if}
        {#if supported && hasRelay}
          <label class="stack">
            <span>Relay pin</span>
            <input type="number" min="0" max="48" placeholder="none" bind:value={relayPin} oninput={() => queue('relay')} />
          </label>
        {/if}
      </div>
      {#if supported && hasRelay}
        <label class="field check">
          <input type="checkbox" bind:checked={relayInv} onchange={() => queue('relay')} />
          <span>Invert relay (active low)</span>
        </label>
        <p class="hint">Switched on while the LEDs are on and off when they're off or asleep, like WLED's relay. Use it for an LED power switch or a relay on the supply.</p>
      {/if}
      {#if hasPower}
        <h5 class="sub">Power</h5>
        <PowerSettings {deviceId} chip={deviceInfo?.chip} />
      {/if}
      <h5 class="sub fw-anchor" bind:this={fwEl}>Firmware</h5>
      {@render firmware()}

    {:else if tab === 'audio'}
      <AudioSettings {deviceId} chip={deviceInfo?.chip} />
    {:else if tab === 'motion'}
      <MotionSettings {deviceId} chip={deviceInfo?.chip} />
    {/if}
  </div>
</div>

<style>
  /* A form, not a page: on a wide screen it keeps to a readable width (left-aligned in the
     card) instead of stretching every box and slider across it. Also the container the
     label/control rows below measure. */
  .settings-section { display: flex; flex-direction: column; gap: 0.6rem; max-width: 42rem; container-type: inline-size; }

  /* Tabs */
  .tabs { display: flex; gap: 0.25rem; border-bottom: 1px solid rgba(255,255,255,0.12); overflow-x: auto; scrollbar-width: none; }
  .tabs button {
    flex: 1 0 auto; padding: 0.5rem 0.25rem; background: none; border: none; color: rgba(255,255,255,0.6);
    font-size: 0.8rem; font-weight: 600; cursor: pointer; border-bottom: 2px solid transparent; white-space: nowrap;
  }
  .tabs button.active { color: #fff; border-bottom-color: #4f8cff; }

  .tab-body { display: flex; flex-direction: column; gap: 0.6rem; min-height: 3rem; padding-top: 0.4rem; }
  .sub { margin: 0.8rem 0 0; font-size: 0.9rem; font-weight: 700; padding-top: 0.6rem; border-top: 1px solid rgba(255,255,255,0.1); }
  .fw-anchor { scroll-margin-top: 1rem; }
  .sub.first { margin-top: 0; padding-top: 0; border-top: 0; }

  /* Fields */
  .field { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; }
  .field.row { flex-direction: row; align-items: center; justify-content: space-between; gap: 0.6rem; }
  /* With room, a label column: the control sits right after its label (all lined up)
     rather than at the far edge with a gap between them. Narrow (a phone), label left,
     control right. */
  @container (min-width: 30rem) {
    .field.row { justify-content: flex-start; }
    .field.row > span:first-child { flex: 0 0 13rem; }
  }
  .field.check { flex-direction: row; align-items: center; gap: 0.5rem; }
  .field > span, .lbl { opacity: 0.8; }
  .lbl { font-size: 0.85rem; }
  /* Field boxes are styled for every panel at once by the devices page (.device-settings). */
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
  .group-strips { margin: 0.25rem 0 0.5rem; padding-left: 1.1rem; font-size: 0.82rem; opacity: 0.8; }
  fieldset.rt { border: 0; margin: 0; padding: 0; min-width: 0; display: contents; }
  fieldset.rt:disabled { display: block; opacity: 0.45; }
  .hint.warn { color: #fca5a5; opacity: 0.95; }
  .link-btn { align-self: flex-start; background: none; border: 0; padding: 0; color: #bfdbfe; font-size: 0.82rem; text-decoration: underline; cursor: pointer; }
</style>
