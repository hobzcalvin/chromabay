<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte';
  import { get } from 'svelte/store';
  import { dev } from '$app/environment';
  import { parseAdvertState, describeAdvert, type AdvertState } from '$lib/advertState';
  import { deviceLibraries } from '$lib/stores/deviceLibraryStore';
  import { lastButtonEvent } from '$lib/deviceSession';
  import { patterns, currentPattern, switchToPattern } from '$lib/stores/patternsStore';
  import { loadSerializedPattern, forceSyncCurrentPattern } from '$lib/flowStore';
  import {
    initBle,
    isBleEnabled,
    enableBle,
    startScan,
    stopScan,
    startBleStateNotifications,
    connectToDevice,
    disconnectFromDevice,
    isDeviceConnected,
    discoverServices,
    // OTA Imports
    getDeviceInfo,
    fetchFirmwareRegistry,
    findLatestFirmware,
    resolveFirmware,
    performOTAUpdate,
    performManualOTAUpdate,
    dropLinkForReboot,
    prefetchFirmware,
    startOTAStatusNotifications,
    stopOTAStatusNotifications,
    startBrightnessNotifications,
    readPowerStatus,
    type DeviceInfo,
    type FirmwareRegistryEntry,
    type OTAUpdateStatus,
    // LED Configuration Imports
    setLedConfiguration,
    getLedConfiguration,
    isNetworkChipset,
    sendBrightnessToDevice,
    setDeviceName,
    getButtonPin,
    setButtonPin,
    type LedConfiguration,
    type LedStripConfig,
    LedChipsets,
    ColorOrders,
    getRotation,
    getFlipH,
    getSerpentine,
    setRotation,
    setFlipH,
    setSerpentine
  } from '$lib/ble';
  import { connectFailure, reconnectStopped } from '$lib/webBluetooth';
  import { DeviceSecuredError } from '$lib/deviceSecurity';
  import { ACCESS, SECURITY_FEAT, accessOf } from '$lib/deviceAccess';
  import { imageVersion, isDowngrade } from '$lib/firmwareVersion';
  import { ownerReset } from '$lib/stores/ownerResetStore';
  import DeviceSecurity from '$lib/components/DeviceSecurity.svelte';
  import OwnerResetDialog from '$lib/components/OwnerResetDialog.svelte';
  import FirmwareOverrideDialog, { type FirmwareAsk } from '$lib/components/FirmwareOverrideDialog.svelte';
  import { watchSentryRelay, stopSentryRelay } from '$lib/sentryRelay';
  import { Capacitor } from '@capacitor/core';
  import { connectedDevices, getConnectedDevicesList, type ConnectedDevice } from '$lib/stores/deviceStore';
  import { deviceSettings, liveBrightness, batteryDim, initializedDevices } from '$lib/stores/deviceUiStore.svelte';
  import LedConfigurationComponent from '$lib/components/LedConfiguration.svelte';
  import { recordDeviceConfig } from '$lib/stores/deviceLayoutStore';
  import { syncCore } from '$lib/deviceSync';
  import UsbFlash from '$lib/components/UsbFlash.svelte';
  import WledConvert from '$lib/components/WledConvert.svelte';
  import DeviceSettingsPanel from '$lib/components/DeviceSettingsPanel.svelte';
  import { firmwareChannel, setFirmwareChannel, firmwareRegistryUrl, firmwareVersionChannel, fetchChannels, MAIN_CHANNEL, type Channel } from '$lib/channel';
  import WifiDevices from '$lib/components/WifiDevices.svelte';
  import WledImportPanel from '$lib/components/WledImportPanel.svelte';
  import { saveStart, saveDone, saveFail, showProblem } from '$lib/saveIndicator';
  import { checkForAppUpdate } from '$lib/appUpdate';
  import { connectWifi, wifiDevices, wifiStatus } from '$lib/stores/wifiDeviceStore';
  import { isWifiId, hostFromWifiId, wifiIdFor } from '$lib/transport';
  import { groupDevices, leaderChanges, nearbyGroupText, type Leaders } from '$lib/playGroups';

  let bleSupported = $state(false);
  let bleEnabled = $state(false);
  let scanning = $state(false);
  let devices: any[] = $state([]);
  // What each found device advertises it's playing (firmware feat >= 11; advertState.ts).
  let adverts: Record<string, AdvertState | null> = $state({});
  // A failure worth telling the user about (connect/scan errors); shown under the scan status.
  let notice = $state('');
  // A button beside the notice: open the chooser again, or reload the page (see webBluetooth.ts).
  // It belongs to the notice it came with, and goes when another one replaces it.
  let offered = $state<{ text: string; action: 'choose' | 'reload' } | null>(null);
  const noticeAction = $derived(offered && offered.text === notice ? offered.action : null);
  // A device whose owner lets nobody else in: say so, with the way to remove them.
  let securedDevice = $state<{ device: any; error: DeviceSecuredError } | null>(null);
  function noteSecured(device: any, error: DeviceSecuredError) {
    notice = error.message;
    securedDevice = { device, error };
  }
  function removeSecuredOwner() {
    if (!securedDevice) return;
    const { device, error } = securedDevice;
    ownerReset.set({ deviceId: device.deviceId, name: device.name || 'the device', buttons: error.buttons, connect: () => connectAndRemember(device) });
  }
  async function connectAndRemember(device: any) {
    await connectToDevice(device);
    rememberDevice(device.deviceId);
    notice = '';
  }
  function removeConnectedOwner(device: any, buttons?: { btn: number; boot: number }) {
    const id = device.deviceId;
    ownerReset.set({ deviceId: id, name: device.name, buttons,
      connect: () => isWifiId(id) ? connectWifi(device.name, hostFromWifiId(id)) : connectAndRemember(shown[id] ?? device) });
  }

  // Firmware the device won't take by itself (unsigned, or older): asked in a dialog that also
  // waits for someone to be at the device, which switches it off and on.
  let firmwareAsk = $state<FirmwareAsk | null>(null);
  $effect(() => {
    const ask = firmwareAsk;
    if (ask && isWifiId(ask.deviceId) && !$connectedDevices.has(ask.deviceId)) void reconnectWifiAfterReboot(ask.deviceId, ask.name);
  });
  function installOrAsk(deviceId: string, to: string | null, unsigned: boolean, install: () => void) {
    const info = getDeviceSettings(deviceId).deviceInfo;
    const secures = (info?.feat ?? 1) >= SECURITY_FEAT;
    if (!unsigned && !(secures && isDowngrade(info?.fw_ver, to))) { install(); return; }
    const name = info?.name || $connectedDevices.get(deviceId)?.name || 'the device';
    firmwareAsk = { deviceId, name, unsigned, from: info?.fw_ver, to, needsOverride: secures, install };
  }

  function offer(text: string, action: 'choose' | 'reload' | null) {
    notice = text;
    offered = action ? { text, action } : null;
  }
  $effect(() => {
    const r = $reconnectStopped;
    if (!r) return;
    untrack(() => {
      reconnectStopped.set(null);
      if (r.reason === 'forgotten') {
        offer(`${r.name} disconnected, and the browser has lost track of it. Open the device list to reconnect.`, 'choose');
      } else {
        offer(`${r.name} isn’t answering. Check that it’s on and in range.`, isWeb ? 'reload' : null);
      }
    });
  });
  // Why Bluetooth can't scan, when it can't: no permission, or no Bluetooth here at all.
  let blePermissionDenied = $state(false);
  // Names an advertised pattern hash can be matched against: My Patterns, and every device
  // library the app has seen.
  const knownPatternNames = $derived(new Set([
    ...$patterns.map((p) => p.meta?.name ?? ''),
    ...Object.values($deviceLibraries).flat().map((p) => p.meta?.name ?? ''),
  ].filter(Boolean)));
  $effect(() => {
    const ev = $lastButtonEvent;
    if (!ev) return;
    const name = untrack(() => $connectedDevices.get(ev.deviceId)?.name) ?? 'Device';
  });
  // deviceId -> last advertisement time (ms). Discovered devices are pruned from `devices`
  // once they've gone quiet for STALE_DEVICE_MS, so a powered-off/out-of-range device stops
  // lingering in the list. The window gives hysteresis so devices don't flicker in and out.
  let lastSeen: Record<string, number> = {};
  const STALE_DEVICE_MS = 10000;
  let pruneTimer: any = null;

  function pruneStaleDevices() {
    const cutoff = Date.now() - STALE_DEVICE_MS;
    // Keep a device if seen recently, OR if we're connected to it (connected devices may stop
    // advertising, and they're shown from the store anyway — never prune those from view here).
    const next = devices.filter(d =>
      (lastSeen[d.deviceId] ?? 0) >= cutoff || $connectedDevices.has(d.deviceId)
    );
    if (next.length !== devices.length) devices = next;
  }
  let isWeb = $state(false);

  // Per-device UI state (phase/ledConfig/deviceInfo/brightness/…) lives in a MODULE store so
  // it survives navigating away from and back to this page — otherwise remount wiped it and
  // forced a fresh (sometimes-failing) BLE re-read, which is what dropped the brightness.
  // See deviceUiStore. `deviceSettings` is deeply-reactive $state; mutate in place.

  // Connected devices from store
  const connectedDevicesList = $derived(getConnectedDevicesList($connectedDevices));

  // Load per-device data as a REACTION to a device being connected, regardless of
  // HOW it connected (native button, web auto-connect, or reconnect after reboot).
  // Previously each connect path initialized state differently, so e.g. web
  // auto-connected devices never loaded their LED config until Settings was opened.
  // Devices to RENDER as connected/connecting, keyed by id — decoupled from the raw BLE store
  // so the UI can: (a) show "connecting" the instant Connect is tapped (before the store adds
  // it), (b) show disconnected instantly on Disconnect, and (c) tolerate TRANSIENT drops — a
  // device that briefly leaves the store isn't yanked from the list; it lingers for a grace
  // period (like the pattern-library hysteresis) so a quick blip doesn't flash the card away.
  // Per-device state (connecting vs ready) still lives in deviceSettings[id].phase.
  let shown = $state<Record<string, any>>({});
  let dropTimers: Record<string, any> = {};
  let intentionalDisconnect = new Set<string>(); // user tapped Disconnect → drop now, no grace
  const CONNECT_GRACE_MS = 8000;
  // A device restarting onto new firmware is gone for longer than a blip: ~2 s of shutdown,
  // the boot itself, then the reconnect backoff. Keep its card (showing "restarting…") meanwhile.
  const REBOOT_GRACE_MS = 45000;
  const shownList = $derived(Object.values(shown));
  // WiFi devices the app can see right now (Bonjour, iOS): listed under Found next to Bluetooth
  // ones. The WiFi section below keeps only remembered hosts that aren't visible.
  const nearbyWifi = $derived($wifiDevices.filter((d) => d.discovered && !$connectedDevices.has(wifiIdFor(d.host))));

  // Play together: connected devices of one group show as one card, the controls on the
  // leader; the others open from their chips. Ids that aren't ready yet stay in the plain list.
  const play = $derived(groupDevices(shownList
    .filter((d: any) => deviceSettings[d.deviceId]?.phase === 'ready')
    .map((d: any) => ({ deviceId: d.deviceId, name: deviceSettings[d.deviceId]?.deviceInfo?.name || d.name, info: deviceSettings[d.deviceId]?.deviceInfo }))));
  const grouped = $derived(new Set(play.groups.flatMap((g) => g.members.map((m) => m.deviceId))));
  let openMember = $state<Record<string, string>>({}); // group → the member whose card is open
  let leaders: Leaders = new Map();
  $effect(() => {
    const r = leaderChanges(leaders, play.groups);
    leaders = r.leaders;
    if (r.notices.length) notice = r.notices.join(' · ');
  });

  // Roles move between devices on their own (a stronger one joins, the leader leaves), so
  // re-read device info of the WiFi devices that can play together.
  let groupPoll: ReturnType<typeof setInterval> | null = null;
  async function pollGroups() {
    for (const d of shownList as any[]) {
      const st = deviceSettings[d.deviceId];
      if (st?.phase !== 'ready' || !isWifiId(d.deviceId) || (st.deviceInfo?.feat ?? 0) < 13) continue;
      try {
        const info = await getDeviceInfo(d.deviceId);
        if (st.deviceInfo) { st.deviceInfo.ptg = info.ptg; st.deviceInfo.ptr = info.ptr; st.deviceInfo.ptl = info.ptl; }
      } catch { /* the next poll tries again */ }
    }
  }

  function removeShown(id: string) {
    if (dropTimers[id]) { clearTimeout(dropTimers[id]); delete dropTimers[id]; }
    delete shown[id];
    delete deviceSettings[id];
    initializedDevices.delete(id);
    stopSentryRelay(id);
  }

  function reconcileShown(list: ConnectedDevice[]) {
    const storeIds = new Set(list.map((d) => d.deviceId));
    for (const d of list) {
      if (dropTimers[d.deviceId]) { clearTimeout(dropTimers[d.deviceId]); delete dropTimers[d.deviceId]; }
      shown[d.deviceId] = d; // (re)appeared → keep/refresh, cancelling any pending drop
      if (!initializedDevices.has(d.deviceId)) {
        initializedDevices.add(d.deviceId);
        initConnectedDevice(d.deviceId);
      }
    }
    // Shown but no longer in the store → grace timer, unless the user explicitly disconnected.
    for (const id of Object.keys(shown)) {
      if (storeIds.has(id)) continue;
      // The link is gone, so whatever we read over it may be stale (a reboot onto new firmware
      // changes the version) and its notification subscriptions died with it. Drop the init
      // marker now so a return within the grace period re-runs the handshake — previously the
      // card survived the blip and its data was never re-read: a successful OTA kept showing
      // the old version until a manual disconnect/reconnect.
      initializedDevices.delete(id);
      if (intentionalDisconnect.has(id) || dropTimers[id]) continue;
      dropTimers[id] = setTimeout(() => {
        delete dropTimers[id];
        if (!get(connectedDevices).has(id)) removeShown(id); // still gone after grace → drop
      }, deviceSettings[id]?.otaSuccess ? REBOOT_GRACE_MS : CONNECT_GRACE_MS);
    }
  }

  $effect(() => {
    const list = connectedDevicesList; // re-run only when the connected set changes
    untrack(() => reconcileShown(list));
  });

  let firmwareRegistry: FirmwareRegistryEntry[] = $state([]);
  // Which build line's firmware to offer: main, or an experimental branch (see $lib/channel.ts).
  let fwChannels = $state<Channel[]>([MAIN_CHANNEL]);
  let espFirmwareRegistryUrl = $derived(firmwareRegistryUrl($firmwareChannel));
  const fwChannelTitle = (id: string) => fwChannels.find((c) => c.id === id)?.title ?? (id || 'Main');
  async function loadFwChannels() {
    const list = await fetchChannels();
    if (!list) { // offline: keep the remembered choice
      if ($firmwareChannel) fwChannels = [MAIN_CHANNEL, { id: $firmwareChannel, title: $firmwareChannel }];
      return;
    }
    fwChannels = [MAIN_CHANNEL, ...list];
    // A remembered channel whose branch is gone falls back to main (for this session only).
    if ($firmwareChannel && !list.some((c) => c.id === $firmwareChannel)) firmwareChannel.set('');
  }
  async function changeFwChannel(id: string) {
    setFirmwareChannel(id);
    firmwareRegistry = [];
    await initializeFirmwareRegistry();
  }

  // Fetch firmware registry on app load
  async function initializeFirmwareRegistry() {
    try {
      firmwareRegistry = await fetchFirmwareRegistry(espFirmwareRegistryUrl);
      // Check for updates for all connected devices
      const connected = getConnectedDevicesList($connectedDevices);
      for (const device of connected) {
        await checkForUpdateSilently(device.deviceId);
      }
    } catch (error) {
      console.error('Failed to initialize firmware registry:', error);
    }
  }

  // Tapping the version: check for (and offer) an app update now, and say what happened.
  let updateChecking = $state(false);
  let updateMsg = $state('');
  async function checkUpdateNow() {
    updateChecking = true; updateMsg = '';
    try { updateMsg = (await checkForAppUpdate({ manual: true })) ?? ''; }
    finally { updateChecking = false; }
  }

  // Build information
  const buildInfo = {
    version: import.meta.env.VITE_VERSION || 'dev',
    commitHash: import.meta.env.VITE_COMMIT_HASH || 'dev',
    buildDate: import.meta.env.VITE_BUILD_DATE || new Date().toISOString(),
    commitMessage: import.meta.env.VITE_COMMIT_MESSAGE || 'Development build'
  };

  // The build date is baked in as a UTC timestamp; show it in the viewer's local
  // timezone so "how current is this?" is obvious at a glance. Falls back to the
  // raw string if it isn't parseable.
  function formatBuildDate(raw: string): string {
    const d = new Date(raw);
    if (isNaN(d.getTime())) return raw;
    return d.toLocaleString(undefined, {
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
      timeZoneName: 'short'
    });
  }

  onMount(async () => {
    groupPoll = setInterval(pollGroups, 10000);
    isWeb = Capacitor.getPlatform() === 'web';
    // Periodically drop discovered devices that have gone quiet (see pruneStaleDevices).
    pruneTimer = setInterval(pruneStaleDevices, 3000);
    // Relay crash reports for any device that connects, now and on every reconnect. Driven by
    // the store, not by this page's init, because a reconnect doesn't re-run that — and both
    // the notification subscription and the device's HELLO are per-connection.
    watchSentryRelay();
    try {
      await initBle();
      bleSupported = true;
      bleEnabled = await isBleEnabled();
    } catch (error: any) {
      console.error('BLE initialization failed:', error);
      // iOS: "BLE permission denied"; Android: "Permission denied." Anything else means this
      // phone/browser has no Bluetooth we can use.
      blePermissionDenied = /permission|denied|unauthori[sz]ed/i.test(String(error?.message ?? error));
    }

    // Native: react to the system Bluetooth toggle, and always scan (no button).
    if (!isWeb) {
      startBleStateNotifications((enabled) => {
        bleEnabled = enabled;
        if (enabled) {
          handleStartScan();
        } else {
          scanning = false;
          devices = [];
          stopScan().catch(() => {});
        }
      });
      if (bleEnabled) handleStartScan(); // always scanning on mobile
    }

    // Initialize firmware registry
    await loadFwChannels();
    await initializeFirmwareRegistry();
    
    // CREATE FAKE DEVICE FOR TESTING (dev mode only, and only when explicitly opted
    // in via localStorage — otherwise it clutters the real connected-device list and
    // gets mistaken for a real device. Enable with:
    //   localStorage.setItem('chromabay:fakeDevice', '1')
    if (dev && typeof localStorage !== 'undefined' && localStorage.getItem('chromabay:fakeDevice') === '1') {
      setTimeout(() => {
        const fakeDeviceId = 'fake-test-device-12345';
        const fakeName = 'TEST ESP32 Device';
        
        // Add to connected devices
        connectedDevices.update(devices => {
          devices.set(fakeDeviceId, { 
            name: fakeName, 
            deviceId: fakeDeviceId,
            services: [],
            lastConnected: Date.now()
          });
          return devices;
        });
        
        // Create fake device settings with all the data needed
        const fakeSettings = {
          phase: 'ready' as const,
          showSettings: false,
          deviceInfo: {
            fw_ver: 'esp32-v0.0.13',
            hw_ver: 'esp32-hw-v1.0',
            heap: 185420
          },
          ledConfig: {
            globalBrightness: 128,
            strips: [{
              chipset: LedChipsets.WS2812_RGB,
              pin: 13,
              numLeds: 144,
              colorOrder: ColorOrders.GRB,
              rmtChannel: 0,
              width: 12,
              height: 12,
              orientation: 0
            }]
          },
          ledConfigLoading: false,
          latestFirmware: null,
          firmwareChoice: null,
          showUpdateConfirmation: false,
          checkingForUpdate: false,
          otaInProgress: false,
          otaSuccess: false,
          otaStatus: null,
          buttonPin: null
        };
        
        deviceSettings[fakeDeviceId] = fakeSettings;
        initializedDevices.add(fakeDeviceId); // it has hardcoded data; skip BLE init

        liveBrightness[fakeDeviceId] = fakeSettings.ledConfig.globalBrightness;
        
        console.log('Fake device created:', fakeDeviceId, fakeSettings);
      }, 2000);
    }
    
    // Auto-check for updates when app is foregrounded.
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onForegrounded);
    }
  });

  // Re-FETCH the registry, don't just re-check against the one we already have. The registry
  // is loaded once at mount and kept for the session, so a session left open — which is
  // exactly what happens while iterating on firmware — never learned that a newer build
  // existed, and this handler kept re-confirming the device was up to date against a stale
  // list. initializeFirmwareRegistry() fetches and then runs the same per-device check.
  //
  // Worth knowing about the freshness ceiling: fetchFirmwareRegistry() cache-busts with a
  // `?t=` query, which defeats the browser cache but NOT GitHub Pages' CDN — it ignores
  // query strings in its cache key (verified: a brand-new `?t=` URL still returned a cached
  // body). So the registry can be up to its 10-minute max-age behind no matter how often
  // this fires, and re-checking on every foreground is what closes that gap in practice.
  function onForegrounded() {
    if (document.visibilityState !== 'visible') return;
    void initializeFirmwareRegistry();
  }

  function getDeviceSettings(deviceId: string) {
    if (!deviceSettings[deviceId]) {
      deviceSettings[deviceId] = {
        phase: 'connecting',
        showSettings: false,
        ledConfig: null,
        ledConfigLoading: false,
        deviceInfo: null,
        otaStatus: null,
        otaInProgress: false,
        otaSuccess: false,
        checkingForUpdate: false,
        showUpdateConfirmation: false,
        latestFirmware: null,
          firmwareChoice: null,
        buttonPin: null
      };
    }
    return deviceSettings[deviceId];
  }

  async function handleEnableBle() {
    try {
      await enableBle();
      bleEnabled = await isBleEnabled();
    } catch (error: any) {
      notice = 'Failed to enable Bluetooth';
      console.error('Enable BLE error:', error);
    }
  }

  // The system settings page for this app (where its Bluetooth permission lives). iOS can't
  // open the system Bluetooth switch itself; Android can.
  async function openBleAppSettings() {
    const { BleClient } = await import('@capacitor-community/bluetooth-le');
    await BleClient.openAppSettings().catch((e) => console.warn('openAppSettings failed', e));
  }
  const isAndroid = Capacitor.getPlatform() === 'android';

  function handleStartScan(reconnecting = false) {
    if (reconnecting) notice = '';
    if (!bleEnabled) {
      return;
    }

    scanning = true;
    devices = [];
    lastSeen = {};

    startScan((result) => {
      // Refresh the "last seen" time on every advertisement so pruneStaleDevices() keeps
      // present devices and drops ones that have gone quiet (see allowDuplicates in startScan).
      lastSeen[result.device.deviceId] = Date.now();
      const adv = parseAdvertState(result.manufacturerData);
      if (adv) adverts[result.device.deviceId] = adv;
      const existingDevice = devices.find(d => d.deviceId === result.device.deviceId);
      if (!existingDevice) {
        devices = [...devices, result.device];
      }

      // Native: auto-reconnect a remembered device that just (re)appeared.
      maybeAutoReconnect(result.device);

      // Handle auto-connection for web
      if (isWeb && result.autoConnected) {
      } else if (isWeb && result.connectError instanceof DeviceSecuredError) {
        noteSecured(result.device, result.connectError);
      } else if (isWeb && result.connectError && connectFailure(result.connectError) !== 'cancelled') {
        offer(`Couldn’t connect to ${result.device.name}. Check that it’s on and not connected to another phone or computer.`,
          connectFailure(result.connectError) === 'timeout' ? 'reload' : null);
      }
    }).then(() => {
      // Web: the picker has closed. Native: requestLEScan resolves once the scan
      // has STARTED and keeps running via the callback, so stay "scanning".
      if (isWeb) scanning = false;
    }).catch((error: any) => {
      scanning = false;
      if (error.name === 'NotFoundError') {
        // Closed without choosing. A blank chooser and a change of mind look the same here.
        // (Opened to reconnect: closing it is enough, the reconnect is already under way.)
        if (!reconnecting) offer('Device not listed? It may be connected to another phone or computer. If none are listed, reload this page.', 'reload');
      } else if (error.name === 'SecurityError') {
        notice = 'Bluetooth access denied. Make sure you clicked the button directly and your site is on HTTPS (or localhost).';
      } else {
        notice = 'Failed to start scanning';
      }
      console.error('Scan error:', error);
    });
  }

  async function handleStopScan() {
    try {
      await stopScan();
      scanning = false;
    } catch (error: any) {
      scanning = false;
      notice = 'Error stopping scan';
      console.error('Stop scan error:', error);
    }
  }

  // --- Auto-reconnect (native, while the app is open) ---
  // Remember devices we've connected to; when a remembered device shows up in the scan
  // again (e.g. it lost power and came back), reconnect without a tap. Native only —
  // Web Bluetooth needs a user gesture to connect.
  const REMEMBERED_KEY = 'chromabay:rememberedDevices';
  function getRemembered(): Set<string> {
    try { return new Set(JSON.parse(localStorage.getItem(REMEMBERED_KEY) || '[]')); } catch { return new Set(); }
  }
  function rememberDevice(id: string) {
    if (!id) return;
    try { const s = getRemembered(); s.add(id); localStorage.setItem(REMEMBERED_KEY, JSON.stringify([...s])); } catch {}
  }
  // A *manual* disconnect is sticky: forget the device so auto-reconnect doesn't
  // immediately pull it back. Only unexpected drops (power loss / out of range) keep
  // their remembered entry and auto-reconnect. Tapping Connect again re-arms it.
  function forgetDevice(id: string) {
    if (!id) return;
    try { const s = getRemembered(); s.delete(id); localStorage.setItem(REMEMBERED_KEY, JSON.stringify([...s])); } catch {}
  }
  const autoConnecting = new Set<string>();
  onDestroy(() => {
    if (pruneTimer) { clearInterval(pruneTimer); pruneTimer = null; }
    if (groupPoll) { clearInterval(groupPoll); groupPoll = null; }
    for (const id of Object.keys(dropTimers)) clearTimeout(dropTimers[id]);
    // Was never removed before, so a remount left the previous listener attached and every
    // foreground ran the check one more time than the last.
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', onForegrounded);
    }
  });

  async function maybeAutoReconnect(device: any) {
    if (isWeb) return;
    const id = device?.deviceId;
    if (!id || autoConnecting.has(id)) return;
    if (get(connectedDevices).has(id)) return;       // already connected
    if (!getRemembered().has(id)) return;            // not one of ours
    autoConnecting.add(id);
    try {
      await connectToDevice(device);
      rememberDevice(id);
    } catch (e) {
      console.warn('Auto-reconnect failed for', id, e);
      // Not ours any more (or signed out): say so once, rather than try every time it's seen.
      if (e instanceof DeviceSecuredError) { forgetDevice(id); noteSecured(device, e); }
    } finally {
      autoConnecting.delete(id);
    }
  }

  async function handleConnect(device: any) {
    // Show the "connecting" card immediately — before the BLE store adds the device.
    intentionalDisconnect.delete(device.deviceId);
    getDeviceSettings(device.deviceId).phase = 'connecting';
    shown[device.deviceId] = device;
    try {
      await connectToDevice(device);
      rememberDevice(device.deviceId);
      // Data loading happens in initConnectedDevice, triggered by reconcileShown once the
      // device lands in the connectedDevices store — same path web auto-connect uses.
    } catch (error: any) {
      if (error instanceof DeviceSecuredError) noteSecured(device, error);
      else notice = `Failed to connect to ${device.name}`;
      console.error('Connect error:', error);
      if (!get(connectedDevices).has(device.deviceId)) removeShown(device.deviceId); // failed → drop card
    }
  }

  // Single place that loads everything a connected device needs. Called once per
  // device by the reactive block above, no matter which connect path was used.
  async function initConnectedDevice(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    // Reset any stale OTA state from a previous (possibly interrupted) session so the
    // UI never shows a frozen "Updating…"/progress bar after reconnect.
    settings.otaInProgress = false;
    settings.otaStatus = null;
    settings.otaSuccess = false;

    // Core handshake: LED config (the brightness slider gates on it) + device info. A
    // just-connected link can NAK the first reads, so retry a few times before giving up.
    let ok = false;
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      try {
        ok = await loadCore(deviceId);
      } catch (e) {
        console.error(`[devices] init read failed for ${deviceId} (attempt ${attempt + 1}):`, e);
      }
      if (!ok && attempt < 2) await new Promise((r) => setTimeout(r, 1200));
    }
    if (!ok) {
      // Couldn't read the device yet — leave it "connecting" (honest) and allow a retry,
      // rather than showing a broken "ready" card with no brightness. Dropping the init
      // marker lets a later reconnect re-run this.
      console.warn(`[devices] ${deviceId} not readable yet — staying 'connecting'`);
      initializedDevices.delete(deviceId);
      return;
    }

    // Fresh from WLED? Bring its settings across before showing the card (wledMigration.ts).
    const { migrateFromWledIfNeeded } = await import('$lib/wledMigration');
    const wled = accessOf(settings.deviceInfo) >= ACCESS.settings && await migrateFromWledIfNeeded(deviceId, settings.deviceInfo);
    if (wled) {
      notice = `Kept your WLED settings: ${wled.summary}.${wled.warnings.length ? ' ' + wled.warnings.join(' ') : ''}`;
      try { await loadCore(deviceId, true); } catch (e) { console.error('reload after WLED import failed', e); }
    }

    // Core loaded → reveal the full card. Remaining loads refine it in place (best-effort).
    settings.phase = 'ready';
    try { settings.buttonPin = await getButtonPin(deviceId); } catch (e) { console.error('getButtonPin failed', e); }
    try {
      // Device-initiated brightness changes (button, schedule→0/restore) → keep the slider
      // in sync. Also mirror into the loaded ledConfig so a later Save persists the same value.
      await startBrightnessNotifications(deviceId, (b) => {
        liveBrightness[deviceId] = b;
        const s = deviceSettings[deviceId];
        if (s?.ledConfig) s.ledConfig.globalBrightness = b;
        // Might be the battery saver dimming it: ask the device (only boards with a battery).
        if (s?.deviceInfo?.power) refreshBatteryDim(deviceId);
      });
    } catch (e) { console.error('brightness subscribe failed', e); }
    try { await checkForUpdateSilently(deviceId); } catch (e) { console.error('update check failed', e); }
    try {
      await startOTAStatusNotifications(deviceId, (status) => {
        settings.otaStatus = status;
        if (status.isError || status.isComplete) settings.otaInProgress = false;
      });
    } catch (e) { console.error('OTA status subscribe failed', e); }
  }

  async function handleDisconnect(deviceId: string) {
    const name = ($connectedDevices.get(deviceId)?.name) ?? shown[deviceId]?.name ?? 'device';
    const wasOta = deviceSettings[deviceId]?.otaInProgress;
    // Reflect disconnected state IMMEDIATELY (no grace period for an intentional disconnect),
    // and stop auto-reconnect from bringing it back.
    intentionalDisconnect.add(deviceId);
    removeShown(deviceId);
    try {
      if (wasOta) await stopOTAStatusNotifications(deviceId);
      await disconnectFromDevice(deviceId);
      forgetDevice(deviceId);
    } catch (error: any) {
      notice = 'Failed to disconnect';
      console.error('Disconnect error:', error);
    }
  }

  // "Upgrade firmware" beside Disconnect: shown when the registry has a different build for this
  // device (the same test the Firmware section uses). It opens Settings at that section.
  const firmwareUpgradable = (settings: any) =>
    accessOf(settings.deviceInfo) >= ACCESS.everything &&
    !!settings.latestFirmware && !settings.otaInProgress && !settings.otaSuccess &&
    settings.deviceInfo?.fw_ver !== settings.latestFirmware.version;
  let fwJump: Record<string, number> = $state({});
  async function openFirmware(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    if (!settings.showSettings) await toggleSettings(deviceId);
    fwJump[deviceId] = (fwJump[deviceId] ?? 0) + 1;
  }

  async function toggleSettings(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    settings.showSettings = !settings.showSettings;
    
    // Auto-load LED config when settings are shown
    if (settings.showSettings && !settings.ledConfig && !settings.ledConfigLoading) {
      await loadCore(deviceId);
    }
    
  }

  // Per-device rename + button-pin edit buffers (keyed by deviceId).
  let renameValue: Record<string, string> = $state({});
  let buttonPinValue: Record<string, string> = $state({});
  // A WLED import (LedConfiguration → Import from WLED) also carries the device's name and
  // button pin; put them in the form fields, and the import's full write sends them too.
  function applyWledExtras(deviceId: string, r: { name?: string; buttonPin?: number }) {
    if (r.name) renameValue[deviceId] = r.name.slice(0, 31);
    if (r.buttonPin !== undefined && r.buttonPin >= 0 && r.buttonPin <= 48) buttonPinValue[deviceId] = String(r.buttonPin);
  }

  // (Pattern advancement on a device's button double-click is handled on the device
  // itself now — it steps through its own stored library. The app no longer pushes a
  // pattern back in response, so devices keep their independent local selection.)

  // Write the device's name, button pin and LED config: three separate writes. There's no
  // Save button: LedConfiguration sends the LED config as you edit it (`only = 'led'`), the
  // name and button pin go out when you leave their boxes (applyIdentity), and a WLED import
  // sends all three. Everything is validated up front so we never half-apply a bad value.
  // Throws on a bad value or a failed write; the caller shows the result.
  async function saveConfiguration(deviceId: string, only?: 'led' | 'identity') {
    const settings = getDeviceSettings(deviceId);

    // --- Validate ---
    const rawPin = (buttonPinValue[deviceId] ?? settings.buttonPin ?? '').toString().trim();
    const pin = rawPin === '' ? null : parseInt(rawPin, 10);
    if (pin != null && (isNaN(pin) || pin < 0 || pin > 48)) {
      throw new Error('Button pin must be 0–48 (or blank for none).');
    }
    const name = (renameValue[deviceId] ?? settings.deviceInfo?.name ?? '').trim();
    if (settings.ledConfig && only !== 'identity') {
      for (const strip of settings.ledConfig.strips) {
        if (!strip.numLeds || strip.numLeds < 1) {
          throw new Error('Each strip needs a LED count before saving.');
        }
        if (!strip.width || strip.width < 1 || !strip.height || strip.height < 1) {
          strip.width = Math.ceil(Math.sqrt(strip.numLeds));
          strip.height = Math.ceil(strip.numLeds / strip.width);
        }
      }
    }

    // --- Apply ---
    // (Not ledConfigLoading: that swaps the whole form for "Loading..." mid-save.)
    try {
      // Name (skip if blank — never clear the device's name — or unchanged).
      if (only !== 'led' && name && name !== settings.deviceInfo?.name) {
        await setDeviceName(deviceId, name);
        if (settings.deviceInfo) settings.deviceInfo.name = name;
        connectedDevices.update(devices => {
          const next = new Map(devices);
          const d = next.get(deviceId);
          if (d) next.set(deviceId, { ...d, name });
          return next;
        });
      }
      if (only !== 'led' && pin !== (settings.buttonPin ?? null)) {
        await setButtonPin(deviceId, pin);
        settings.buttonPin = pin;
      }
      if (settings.ledConfig && only !== 'identity') {
        console.log(`[devices] 💾 saveConfiguration → ${deviceId}: ${settings.ledConfig.strips.length} strip(s)`, JSON.parse(JSON.stringify(settings.ledConfig)));
        await setLedConfiguration(deviceId, settings.ledConfig);
        recordDeviceConfig(deviceId, name || undefined, settings.ledConfig.strips);
        void refreshNetStatus(deviceId);
      }
    } catch (error: any) {
      console.error('Save configuration error:', error);
      throw error;
    }
  }
  // After a save, ask the device how its networked strips are doing (sending, can't find the
  // target, no memory for it) and show that; the status read on connect is about the old
  // settings. It takes a moment to look the target up, so ask again while it's resolving.
  const netStatusRun: Record<string, number> = {};
  async function refreshNetStatus(deviceId: string) {
    const run = (netStatusRun[deviceId] = (netStatusRun[deviceId] ?? 0) + 1);
    const settings = getDeviceSettings(deviceId);
    const networked = () => (settings.ledConfig?.strips ?? []).some((s: any) => isNetworkChipset(s.chipset));
    for (let i = 0; i < 6 && networked(); i++) {
      await new Promise((r) => setTimeout(r, 1500));
      if (netStatusRun[deviceId] !== run || !settings.showSettings) return; // a newer save, or closed
      let now;
      try { now = await getLedConfiguration(deviceId); } catch { return; }
      const strips = settings.ledConfig?.strips ?? [];
      if (netStatusRun[deviceId] !== run || now.strips.length !== strips.length) return;
      now.strips.forEach((s, k) => {
        strips[k].netStatus = s.netStatus; strips[k].netFrames = s.netFrames; strips[k].netFps = s.netFps;
      });
      if (!now.strips.some((s) => s.netStatus === 'resolving')) return;
    }
  }

  // Name / button pin: applied when you leave the box (or press Return), not per keystroke —
  // a rename re-advertises the device under the new name.
  async function applyIdentity(deviceId: string) {
    const tok = saveStart();
    try {
      await saveConfiguration(deviceId, 'identity');
      saveDone(tok);
    } catch (e: any) {
      saveFail(tok, e?.message ?? String(e));
    }
  }

  // Device info + LED config, through deviceSync: read once per connection, and on firmware
  // that reports content generations the config isn't re-read at all when it hasn't changed.
  // `force` re-reads both (after a WLED import rewrote them).
  async function loadCore(deviceId: string, force = false): Promise<boolean> {
    const settings = getDeviceSettings(deviceId);
    settings.ledConfigLoading = true;
    try {
      const core = await syncCore(deviceId, { force });
      if (core.info) {
        settings.deviceInfo = core.info;
        batteryDim[deviceId] = core.info.dimFrom ? { from: core.info.dimFrom, pct: core.info.bat ?? -1 } : null;
      }
      settings.ledConfig = core.config;
      liveBrightness[deviceId] = core.config.globalBrightness;
      console.log(`[devices] ✅ config ${core.fromCache ? 'unchanged (saved copy)' : 'loaded'} for ${deviceId}: ${core.config.strips.length} strip(s), brightness ${core.config.globalBrightness}`);
      return true;
    } catch (error: any) {
      console.error(`[devices] ❌ config load FAILED for ${deviceId}:`, error);
      settings.ledConfig = null;
      return false;
    } finally {
      settings.ledConfigLoading = false;
    }
  }


  // Live brightness: applies immediately as the slider moves (no Save button). We
  // throttle the BLE writes so a fast drag doesn't flood the connection, but always
  // send a trailing write so the final resting value lands. The firmware applies it
  // instantly and persists once the slider settles.
  const BRIGHTNESS_MIN_INTERVAL_MS = 40;
  let brightnessThrottle: Record<string, { last: number; timer: any; pending: number | null }> = {};
  // liveBrightness is imported from deviceUiStore (module scope, survives navigation).

  // Manual "install from a file" selections, keyed by deviceId. Kept out of
  // deviceSettings (like liveBrightness) so picking a file doesn't churn the shared
  // settings object. The .sig is optional — without it we flash unsigned.
  type ManualFw = {
    bin?: ArrayBuffer; binName?: string; binSize?: string;
    sig?: ArrayBuffer; sigName?: string;
    error?: string;
  };
  let manualFw: Record<string, ManualFw> = $state({});

  // Read a user-picked firmware/signature file into memory. Works in the iOS WKWebView:
  // a plain <input type="file"> opens the Files/iCloud document picker and we get the
  // bytes via File.arrayBuffer(). We don't restrict `accept` because iOS maps unknown
  // extensions (.bin/.sig) unreliably, which would grey out valid files in the picker.
  async function pickManualFile(deviceId: string, kind: 'bin' | 'sig', event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    // Read back through the store getter so `mf` is the reactive proxy, not a raw literal
    // (`x ??= {}` evaluates to the RHS object, which Svelte hasn't proxied yet).
    if (!manualFw[deviceId]) manualFw[deviceId] = {};
    const mf = manualFw[deviceId];
    mf.error = undefined;
    if (!file) return;
    try {
      const buf = await file.arrayBuffer();
      if (kind === 'bin') {
        mf.bin = buf;
        mf.binName = file.name;
        mf.binSize = `${Math.round(buf.byteLength / 1024)} KB`;
      } else {
        if (buf.byteLength !== 64) {
          mf.sig = undefined; mf.sigName = undefined;
          mf.error = `Signature must be exactly 64 bytes (this file is ${buf.byteLength}). Pick the .sig that matches this build, or leave it empty to flash unsigned.`;
          return;
        }
        mf.sig = buf;
        mf.sigName = file.name;
      }
    } catch (e) {
      mf.error = 'Could not read that file.';
    }
  }

  // The device has installed the update and is restarting. Drop our (about to be dead) link
  // so the reconnect starts now rather than whenever the phone notices; when the device comes
  // back, reconcileShown re-runs initConnectedDevice, which re-reads the version, re-checks
  // for updates and clears the "restarting…" state.
  async function afterOtaInstalled(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    const name = settings.deviceInfo?.name || ($connectedDevices.get(deviceId)?.name) || shown[deviceId]?.name || 'device';
    await dropLinkForReboot(deviceId);
    if (isWifiId(deviceId)) void reconnectWifiAfterReboot(deviceId, name);
  }

  // BLE devices auto-reconnect (ble.ts scheduleReconnect); WiFi ones don't, so retry here.
  async function reconnectWifiAfterReboot(deviceId: string, name: string) {
    const host = hostFromWifiId(deviceId);
    const deadline = Date.now() + REBOOT_GRACE_MS;
    await new Promise((r) => setTimeout(r, 3000)); // it's still shutting down
    while (Date.now() < deadline && !intentionalDisconnect.has(deviceId)) {
      if (get(connectedDevices).has(deviceId)) return;
      try { await connectWifi(name, host); return; }
      catch { await new Promise((r) => setTimeout(r, 2000)); }
    }
  }

  async function handleManualOTAUpdate(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    const mf = manualFw[deviceId];
    if (!mf?.bin) return;

    settings.otaInProgress = true;
    settings.otaSuccess = false;
    settings.showUpdateConfirmation = false;
    settings.otaStatus = { statusMessage: 'Starting manual update...', progress: 0 };

    try {
      await performManualOTAUpdate(
        deviceId,
        mf.bin,
        mf.sig ?? null,
        (status) => {
          settings.otaStatus = status;
          if (status.isError || status.isComplete) settings.otaInProgress = false;
          if (status.isComplete && !status.isError) settings.otaSuccess = true;
        }
      );
      manualFw[deviceId] = {};
      await afterOtaInstalled(deviceId);
    } catch (error: any) {
      showProblem(`Firmware update failed: ${error?.message ?? error}`);
      console.error('Manual OTA update error:', error);
      settings.otaInProgress = false;
      settings.otaSuccess = false;
    }
  }

  function sendBrightnessThrottled(deviceId: string, value: number) {
    let t = brightnessThrottle[deviceId];
    if (!t) { t = brightnessThrottle[deviceId] = { last: 0, timer: null, pending: null }; }
    const now = performance.now();
    const elapsed = now - t.last;
    if (elapsed >= BRIGHTNESS_MIN_INTERVAL_MS) {
      t.last = now;
      t.pending = null;
      sendBrightnessToDevice(deviceId, value).catch((e) => console.error('Brightness send failed:', e));
    } else {
      t.pending = value;
      if (!t.timer) {
        t.timer = setTimeout(() => {
          t.timer = null;
          if (t!.pending != null) {
            const v = t!.pending; t!.pending = null;
            t!.last = performance.now();
            sendBrightnessToDevice(deviceId, v).catch((e) => console.error('Brightness send failed:', e));
          }
        }, BRIGHTNESS_MIN_INTERVAL_MS - elapsed);
      }
    }
  }

  // Low battery: the device lowers its own brightness and says so; moving the slider (or
  // "Back to N") hands control back to the user until it's on USB again.
  const dimRefresh: Record<string, ReturnType<typeof setTimeout>> = {};
  function refreshBatteryDim(deviceId: string) {
    clearTimeout(dimRefresh[deviceId]);
    dimRefresh[deviceId] = setTimeout(async () => {
      const p = await readPowerStatus(deviceId);
      if (p) batteryDim[deviceId] = p.dimfrom ? { from: p.dimfrom, pct: Math.round(p.pct) } : null;
    }, 800);
  }

  function handleBrightnessInput(deviceId: string, value: number) {
    batteryDim[deviceId] = null;
    const settings = getDeviceSettings(deviceId);
    // Keep ledConfig in sync so the next LED config write carries the same value.
    if (settings.ledConfig) settings.ledConfig.globalBrightness = value;
    liveBrightness[deviceId] = value; // reactive, drives slider + readout in place
    sendBrightnessThrottled(deviceId, value);
  }

  async function checkForUpdateSilently(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    try {
      // Lazily (re)fetch the registry if the one-shot mount load failed or raced
      // a remount — otherwise an empty registry sticks and we'd wrongly show
      // "no firmware available" even though the live registry is fine.
      if (firmwareRegistry.length === 0) {
        firmwareRegistry = await fetchFirmwareRegistry(espFirmwareRegistryUrl);
      }
      if (firmwareRegistry.length === 0) return;

      // Don't bail when device info is missing — if we can't read the current
      // version we should still surface the latest firmware and offer it. Variant-aware:
      // pass the device's OTA slot so we pick the WiFi build only where it fits, else no-WiFi.
      const choice = resolveFirmware(firmwareRegistry, settings.deviceInfo?.chip, settings.deviceInfo?.hw_ver, settings.deviceInfo?.slot);
      settings.firmwareChoice = choice;
      settings.latestFirmware = choice.recommended;
      // Prefetch the latest image into the offline cache now (while presumably online),
      // so the actual OTA can run even if internet drops later. Best-effort, non-blocking.
      if (settings.latestFirmware) {
        const baseUrl = 'https://chromabay.app';
        prefetchFirmware(
          settings.latestFirmware.version,
          settings.latestFirmware.date,
          `${baseUrl}/${settings.latestFirmware.path}`,
          `${baseUrl}/${settings.latestFirmware.signaturePath}`
        );
      }
      // Offer an update unless we positively know the device is already on the
      // latest version. Unknown current version => offer (better to ask).
      settings.showUpdateConfirmation =
        !!settings.latestFirmware &&
        settings.deviceInfo?.fw_ver !== settings.latestFirmware.version;
    } catch (error: any) {
      console.error('Silent firmware check error:', error);
    }
  }

  async function checkForUpdate(deviceId: string) {
    await checkForUpdateSilently(deviceId);
  }

  async function handlePerformOTAUpdate(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    if (!settings.latestFirmware) return;
    
    settings.otaInProgress = true;
    settings.otaSuccess = false;
    settings.showUpdateConfirmation = false;
    settings.otaStatus = { statusMessage: 'Starting OTA update...', progress: 0 };

    const baseUrl = 'https://chromabay.app';
    const firmwareUrl = `${baseUrl}/${settings.latestFirmware.path}`;
    const signatureUrl = `${baseUrl}/${settings.latestFirmware.signaturePath}`;

    try {
      await performOTAUpdate(
        deviceId,
        firmwareUrl,
        signatureUrl,
        (status) => {
          settings.otaStatus = status;
          if (status.isError || status.isComplete) {
            settings.otaInProgress = false;
          }
          if (status.isComplete && !status.isError) {
            settings.otaSuccess = true;
          }
          // The status callback fires outside Svelte reactivity — reassign so the
          // progress bar and success state actually re-render.
        },
        settings.latestFirmware.version,
        settings.latestFirmware.date
      );
      await afterOtaInstalled(deviceId);
    } catch (error: any) {
      showProblem(`Firmware update failed: ${error?.message ?? error}`);
      console.error('OTA update error:', error);
      settings.otaInProgress = false;
      settings.otaSuccess = false;
    }
  }

  function addLedStrip(deviceId: string) {
    const settings = getDeviceSettings(deviceId);
    if (!settings.ledConfig) return;
    
    const newStrip: LedStripConfig = {
      chipset: LedChipsets.WS2812_RGB,
      pin: 13,
      clockPin: 0,     // only used by 4-wire SPI chipsets (APA102/SK9822)
      numLeds: null,   // blank until the user enters a count (width/height auto-fill)
      colorOrder: ColorOrders.GRB,
      rmtChannel: 0,
      width: null,
      height: null,
      orientation: 0
    };
    settings.ledConfig.strips = [...settings.ledConfig.strips, newStrip];
  }

  function removeLedStrip(deviceId: string, index: number) {
    const settings = getDeviceSettings(deviceId);
    if (!settings.ledConfig) return;
    settings.ledConfig.strips = settings.ledConfig.strips.filter((_: any, i: number) => i !== index);
  }

  function updateStripOrientation(deviceId: string, stripIndex: number, field: 'rotation' | 'flipH' | 'serpentine', value: number | boolean) {
    const settings = getDeviceSettings(deviceId);
    if (!settings.ledConfig) return;
    const strip = settings.ledConfig.strips[stripIndex];
    if (!strip) return;
    
    if (field === 'rotation' && typeof value === 'number') {
      strip.orientation = setRotation(strip.orientation, value);
    } else if (field === 'flipH' && typeof value === 'boolean') {
      strip.orientation = setFlipH(strip.orientation, value);
    } else if (field === 'serpentine' && typeof value === 'boolean') {
      strip.orientation = setSerpentine(strip.orientation, value);
    }
  }
</script>

{#snippet linkIcon(kind: 'ble' | 'wifi')}
  <svg class="link-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor"
    stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img"
    aria-label={kind === 'ble' ? 'Bluetooth' : 'WiFi'}>
    {#if kind === 'ble'}
      <path d="M7 7l10 10-5 5V2l5 5L7 17" />
    {:else}
      <path d="M5 12.55a11 11 0 0 1 14 0" /><path d="M1.42 9a16 16 0 0 1 21.16 0" />
      <path d="M8.53 16.11a6 6 0 0 1 6.95 0" /><circle cx="12" cy="20" r="0.5" fill="currentColor" />
    {/if}
  </svg>
{/snippet}

{#snippet firmwareSection(device: any, settings: any)}
  {@const mf = manualFw[device.deviceId] ?? {}}
  {#if accessOf(settings.deviceInfo) < ACCESS.everything}
    <p class="fw-note">Only this device's owner can change its firmware (now {settings.deviceInfo?.fw_ver}).</p>
  {:else}
  <div class="fw-section">
    {#if settings.deviceInfo}
      <div class="info-grid">
        <div><strong>Installed:</strong> {settings.deviceInfo.fw_ver}</div>
        {#if settings.deviceInfo.board === 'cb-ctrl-a'}<div><strong>Board:</strong> ChromaBay controller</div>{/if}
      </div>
    {/if}
    {#if fwChannels.length > 1 || $firmwareChannel}
      <label class="fw-channel">
        <span>Build</span>
        <select value={$firmwareChannel} disabled={settings.otaInProgress} onchange={(e) => changeFwChannel(e.currentTarget.value)}>
          {#each fwChannels as c (c.id)}<option value={c.id}>{c.id ? `🧪 ${c.title}` : 'Main'}</option>{/each}
        </select>
      </label>
      {#if firmwareVersionChannel(settings.deviceInfo?.fw_ver) !== $firmwareChannel}
        <p class="fw-note">This device runs {firmwareVersionChannel(settings.deviceInfo?.fw_ver) ? `the experimental “${fwChannelTitle(firmwareVersionChannel(settings.deviceInfo?.fw_ver))}” build` : 'the main build'}; installing below switches it to {$firmwareChannel ? `“${fwChannelTitle($firmwareChannel)}”` : 'main'}.</p>
      {/if}
    {/if}
    {#if settings.otaInProgress}
      <div class="ota-progress">
        <p>{settings.otaStatus?.statusMessage || 'Updating...'}</p>
        <div class="progress-bar">
          <div class="progress-fill" style="width: {settings.otaStatus?.progress ?? 0}%"></div>
        </div>
      </div>
    {:else if settings.otaSuccess}
      <p style="color: #4caf50; font-weight: 600;">✓ Update installed — device restarting, reconnecting…</p>
    {:else}
      {#if settings.latestFirmware && settings.deviceInfo?.fw_ver === settings.latestFirmware.version}
        <p>Firmware is up to date - Current: {settings.deviceInfo.fw_ver}
          {#if settings.firmwareChoice?.recommended?.wifi === false}<span class="fw-variant">(no-WiFi build)</span>{/if}
        </p>
      {:else if settings.latestFirmware}
        <div class="update-available">
          <p>Latest firmware: <strong>{settings.latestFirmware.version}</strong>
            {#if settings.latestFirmware.wifi !== undefined}<span class="fw-variant">{settings.latestFirmware.wifi ? 'WiFi build' : 'no-WiFi build'}</span>{/if}
            (current: {settings.deviceInfo?.fw_ver || 'unknown'})</p>
          <div class="update-actions">
            <button class="btn success" onclick={() => installOrAsk(device.deviceId, settings.latestFirmware.version, false, () => handlePerformOTAUpdate(device.deviceId))}>
              Update to {settings.latestFirmware.version}
            </button>
          </div>
        </div>
      {:else}
        <p>No firmware available in the registry yet.</p>
      {/if}
      {#if settings.firmwareChoice?.wifi && !settings.firmwareChoice.wifiFits}
        <p class="fw-note">📶 A WiFi build is available but is larger than this device's current
          partition, so it can't be installed over the air. Flash it via USB (repartitions the
          device) to enable WiFi / streaming.</p>
      {/if}

      <!-- Manual "install from a file" — a specific ChromaBay build, or another firmware
           (e.g. reverting to WLED). <input type="file"> opens the document picker on iOS. -->
      <details class="manual-fw">
        <summary>Install from a file…</summary>
        <p class="manual-hint">
          Flash a firmware image stored on this phone. Use a matching ChromaBay
          <code>.bin</code> + <code>.sig</code> for a verified install, or just a
          <code>.bin</code> to flash an unsigned image (e.g. going back to WLED). The image
          must be built for this device's chip (ESP32).
        </p>

        <label class="file-row">
          <span>Firmware <code>.bin</code></span>
          <input type="file" onchange={(e) => pickManualFile(device.deviceId, 'bin', e)} />
        </label>
        {#if mf.binName}<p class="file-name">✓ {mf.binName} · {mf.binSize}</p>{/if}

        <label class="file-row">
          <span>Signature <code>.sig</code> <em>(optional)</em></span>
          <input type="file" onchange={(e) => pickManualFile(device.deviceId, 'sig', e)} />
        </label>
        {#if mf.sigName}<p class="file-name">✓ {mf.sigName}</p>{/if}

        {#if mf.error}<p class="fw-note err">{mf.error}</p>{/if}

        {#if mf.bin}
          {#if mf.sig}
            <p class="fw-note ok">Signed install — the device verifies the signature before booting it.</p>
          {:else}
            <p class="fw-note warn">⚠ Unsigned — the signature check is skipped. Only flash firmware you trust; a wrong or corrupt image can require USB recovery.</p>
          {/if}
          <button class="btn success" onclick={() => installOrAsk(device.deviceId, imageVersion(mf.bin!), !mf.sig, () => handleManualOTAUpdate(device.deviceId))}>
            Flash {mf.sig ? 'signed' : 'unsigned'} image
          </button>
        {/if}
      </details>
    {/if}
  </div>
  {/if}
{/snippet}

<!-- A connected device: name, live brightness, and (Settings ▸) every setting in tabs. -->
{#snippet deviceCard(device: any, settings: any)}
  <!-- The store's copy is re-read when the owner changes; the card's isn't. -->
  {@const accessNow = accessOf(($connectedDevices.get(device.deviceId)?.deviceInfo as any) ?? settings.deviceInfo)}
  <div class="device-card connected">
    <div class="device-header">
      <h3 class="device-name">{device.name}</h3>
      {#if settings.ledConfig}
        <div class="brightness-bar">
          <span class="bri-label">Brightness</span>
          <input type="range" min="0" max="255"
            value={liveBrightness[device.deviceId] ?? settings.ledConfig.globalBrightness}
            oninput={(e) => handleBrightnessInput(device.deviceId, parseInt(e.currentTarget.value))} />
          <span class="bri-value">{liveBrightness[device.deviceId] ?? settings.ledConfig.globalBrightness}</span>
        </div>
        {#if batteryDim[device.deviceId]}
          {@const dim = batteryDim[device.deviceId]!}
          <div class="bat-dim">
            <span>🔋 Battery low{dim.pct >= 0 ? ` (${dim.pct}%)` : ''}: dimmed from {dim.from} to make it last longer.</span>
            <button class="btn secondary small" onclick={() => handleBrightnessInput(device.deviceId, dim.from)}>Back to {dim.from}</button>
          </div>
        {/if}
      {/if}
      <div class="device-actions">
        <button class="btn danger small" onclick={() => handleDisconnect(device.deviceId)} disabled={settings.otaInProgress}>
          Disconnect
        </button>
        {#if firmwareUpgradable(settings)}
          <button class="btn success small" onclick={() => openFirmware(device.deviceId)}>Upgrade firmware</button>
        {/if}
      </div>
    </div>

    <button class="settings-toggle" aria-expanded={!!settings.showSettings} onclick={() => toggleSettings(device.deviceId)}>
      <span class="tri" class:open={settings.showSettings} aria-hidden="true">▶</span> Settings
    </button>
    {#if settings.showSettings && accessNow < ACCESS.settings}
      <div class="device-settings guest">
        <DeviceSecurity deviceId={device.deviceId} deviceInfo={settings.deviceInfo} onRemoveOwner={(b) => removeConnectedOwner(device, b)} />
      </div>
    {:else if settings.showSettings}
      {#snippet leds()}
        <LedConfigurationComponent
          {settings}
          deviceId={device.deviceId}
          idPrefix={isWeb ? 'web' : ''}
          onAddStrip={addLedStrip}
          onRemoveStrip={removeLedStrip}
          onSaveConfig={saveConfiguration}
        />
      {/snippet}
      {#snippet nameField()}
        <label class="stack">
          <span>Name</span>
          <input type="text" maxlength="31" placeholder="Device name"
            value={renameValue[device.deviceId] ?? settings.deviceInfo?.name ?? device.name}
            oninput={(e) => (renameValue[device.deviceId] = e.currentTarget.value)}
            onchange={() => applyIdentity(device.deviceId)} />
        </label>
      {/snippet}
      {#snippet buttonPinField()}
        <label class="stack">
          <span>Button pin</span>
          <input type="number" min="0" max="48" placeholder="none"
            value={buttonPinValue[device.deviceId] ?? (settings.buttonPin ?? '')}
            oninput={(e) => (buttonPinValue[device.deviceId] = e.currentTarget.value)}
            onchange={() => applyIdentity(device.deviceId)} />
        </label>
      {/snippet}
      {#snippet firmware()}
        {@render firmwareSection(device, settings)}
        <WledImportPanel {settings} deviceId={device.deviceId} onSaveConfig={saveConfiguration} onWledImport={applyWledExtras} />
      {/snippet}
      <div class="device-settings">
        <DeviceSettingsPanel deviceId={device.deviceId} deviceInfo={settings.deviceInfo}
          {leds} {nameField} {buttonPinField} {firmware} showFirmware={fwJump[device.deviceId] ?? 0}
          onRemoveOwner={(b) => removeConnectedOwner(device, b)} />
      </div>
    {/if}
  </div>
{/snippet}

<!-- Shown while a device is connected at the BLE level but still handshaking (reading its
     settings/info). To the user this IS the connection process — no half-populated card. -->
{#snippet connectingCard(device: any)}
  <div class="device-card connected connecting">
    <div class="device-header">
      <h3 class="device-name">{device.name}</h3>
      <div class="connecting-status"><span class="spinner" aria-hidden="true"></span> Connecting… reading settings</div>
      <div class="device-actions">
        <button class="btn danger small" onclick={() => handleDisconnect(device.deviceId)}>Cancel</button>
      </div>
    </div>
  </div>
{/snippet}

<main>
  <header>
    <h1 class="page-title">ChromaBay</h1>
    <p class="page-subtitle byline">by <a href="https://revoltlabs.co" target="_blank" rel="noopener">ReVolt Labs</a></p>
  </header>


  <!-- Devices List -->
  <section class="devices">
    <h2 class="page-section">Devices</h2>
    <!-- Bluetooth: scanning (native, always on), the picker button (web), or why neither. -->
    <div class="controls" data-tour-target="connect">
      {#if isWeb}
        {#if bleSupported}
          <button class="btn primary" onclick={() => handleStartScan()}>Select ESP32 Device</button>
        {:else}
          <p class="scan-status">This browser can't use Bluetooth. Use Chrome or Edge, or the ChromaBay app.</p>
        {/if}
      {:else if blePermissionDenied}
        <p class="scan-status">ChromaBay isn't allowed to use Bluetooth, so it can't find devices.</p>
        <button class="btn primary small" onclick={openBleAppSettings}>Open Settings</button>
      {:else if !bleSupported}
        <p class="scan-status">Bluetooth isn't available on this device.</p>
      {:else if !bleEnabled}
        <p class="scan-status">Bluetooth is off, so ChromaBay can't find devices.{#if !isAndroid} Turn it on in Control Center or Settings.{/if}</p>
        {#if isAndroid}<button class="btn primary small" onclick={handleEnableBle}>Turn on Bluetooth</button>{/if}
      {:else if scanning}
        <p class="scan-status"><span aria-hidden="true">🔍</span> Scanning…</p>
      {:else}
        <p class="scan-status">Not scanning for Bluetooth devices.</p>
        <button class="btn primary small" onclick={() => handleStartScan()}>Scan again</button>
      {/if}
      {#if notice}
        <p class="notice">{notice}
          {#if noticeAction === 'choose'}<button class="link-btn act" onclick={() => handleStartScan(true)}>Reconnect</button>
          {:else if noticeAction === 'reload'}<button class="link-btn act" onclick={() => location.reload()}>Reload page</button>
          {:else if securedDevice?.error.message === notice}<button class="link-btn act" onclick={removeSecuredOwner}>Remove its owner…</button>{/if}
          <button class="link-btn" onclick={() => (notice = '')} aria-label="Dismiss">✕</button></p>
      {/if}
    </div>

    <div class="device-list">
      <!-- Connected devices (and ones still handshaking) first. -->
      {#each play.groups as g (g.name)}
        {@const open = openMember[g.name] ?? g.leader?.deviceId}
        <div class="group-card">
          <div class="group-head">
            <span class="group-title">“{g.name}” playing together</span>
            <div class="group-chips">
              {#each g.members as m (m.deviceId)}
                <button class="chip" class:on={m.deviceId === open}
                  onclick={() => (openMember[g.name] = m.deviceId)}>{m === g.leader ? '★ ' : ''}{m.name}</button>
              {/each}
            </div>
            {#if !g.leader}
              <p class="group-note">The leader isn't connected to this app; each device here shows its picture.</p>
            {:else if open !== g.leader.deviceId}
              <p class="group-note">Patterns and brightness come from {g.leader.name}. This one's own settings:</p>
            {/if}
          </div>
          {#each g.members as m (m.deviceId)}
            {#if m.deviceId === open}
              {@const device = shown[m.deviceId]}
              {#if device}{@render deviceCard(device, deviceSettings[m.deviceId])}{/if}
            {/if}
          {/each}
        </div>
      {/each}
      {#each shownList as device (device.deviceId)}
        {@const settings = deviceSettings[device.deviceId]}
        {#if grouped.has(device.deviceId)}
          <!-- in a group card above -->
        {:else if settings?.phase === 'ready'}
          {@render deviceCard(device, settings)}
        {:else if settings}
          {@render connectingCard(device)}
        {/if}
      {/each}

      {#if !isWeb}
        <!-- Mobile: Show available devices to connect to -->
        {#each devices as device}
          {@const isConnected = !!shown[device.deviceId] || $connectedDevices.has(device.deviceId)}
          {@const playing = describeAdvert(adverts[device.deviceId], knownPatternNames)}
          
          {#if !isConnected}
            <div class="device-card available">
              <div class="device-header found-row">
                <div class="device-info">
                  <h3>{@render linkIcon('ble')}{device.name || 'Unknown Device'}</h3>
                  {#if playing}
                    <p class="device-playing">{playing}</p>
                  {/if}
                </div>
                <div class="device-actions">
                  <button class="btn primary small" onclick={() => handleConnect(device)}>
                    Connect
                  </button>
                </div>
              </div>
            </div>
          {/if}
        {/each}
        {#each nearbyWifi as d (d.host)}
          {@const st = $wifiStatus[d.host]}
          <div class="device-card available">
            <div class="device-header found-row">
              <div class="device-info">
                <h3>{@render linkIcon('wifi')}{d.name}</h3>
                <p class="device-id">{d.host}</p>
                {#if nearbyGroupText(d)}<p class="device-playing">{nearbyGroupText(d)}</p>{/if}
              </div>
              <div class="device-actions">
                <button class="btn primary small" disabled={st?.state === 'connecting'} onclick={() => connectWifi(d.name, d.host).catch(() => {})}>
                  {st?.state === 'connecting' ? 'Connecting…' : 'Connect'}
                </button>
              </div>
            </div>
            {#if st?.state === 'error'}
              <p class="wifi-err">{st.secured ? '' : 'Couldn’t connect: '}{st.error}
                {#if st.secured}<button class="link-btn act" onclick={() => ownerReset.set({ deviceId: wifiIdFor(d.host), name: d.name, buttons: st.secured?.buttons, connect: () => connectWifi(d.name, d.host) })}>Remove its owner…</button>{/if}</p>
            {/if}
          </div>
        {/each}
      {/if}
    </div>

  </section>

  <!-- Control devices over WiFi (WebSocket). Only functional on native + local dev. -->
  <WifiDevices />

  <!-- Install / add a device — one compact section; each method expands only when engaged. -->
  <section class="install-section">
    <h2 class="install-title">Install on a device</h2>
    <p class="install-intro">Put ChromaBay on new hardware, or convert a device running WLED.</p>
    <UsbFlash />
    <WledConvert />
  </section>


  <footer>
    <div class="build-info">
      <!-- Tap the version to check for an app update. -->
      <button class="version-btn" onclick={checkUpdateNow} disabled={updateChecking}>
        📦 Version <code>{buildInfo.version}</code> • <code>{buildInfo.commitHash.slice(0, 7)}</code> • 🕒 {formatBuildDate(buildInfo.buildDate)}
      </button>
      {#if updateChecking}<p class="update-msg">Checking for an update…</p>
      {:else if updateMsg}<p class="update-msg">{updateMsg}</p>{/if}
    </div>
  </footer>
  {#if $ownerReset}<OwnerResetDialog target={$ownerReset} onClose={() => ownerReset.set(null)} />{/if}
  {#if firmwareAsk}<FirmwareOverrideDialog ask={firmwareAsk} onClose={() => (firmwareAsk = null)} />{/if}
</main>

<style>
  main {
    padding: 2rem;
    max-width: 1200px;
    margin: 0 auto;
    min-height: 100vh;
    background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
    color: white;
  }

  header {
    margin-bottom: 1rem;
  }
  /* The byline belongs to the (centered) title, not to the page body. */
  header .byline { text-align: center; }

  .controls {
    margin-bottom: 1rem;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem 0.75rem;
  }
  .scan-status { margin: 0; font-size: 0.95rem; opacity: 0.9; }
  .notice { flex-basis: 100%; margin: 0; font-size: 0.85rem; color: #fde68a; }
  .notice .act { text-decoration: underline; }
  .notice .link-btn { background: none; border: 0; color: inherit; cursor: pointer; padding: 0 0.25rem; }

  .devices {
    margin-bottom: 3rem;
  }


  .device-list {
    display: flex;
    flex-direction: column;
    gap: 1rem;
  }

  .device-card {
    background: rgba(255, 255, 255, 0.1);
    backdrop-filter: blur(10px);
    border-radius: 12px;
    border: 1px solid rgba(255, 255, 255, 0.2);
    overflow: hidden;
    transition: all 0.3s ease;
  }

  .group-card {
    border-radius: 14px;
    border: 1px solid rgba(168, 85, 247, 0.5);
    background: rgba(168, 85, 247, 0.08);
    padding: 0.6rem;
    display: flex;
    flex-direction: column;
    gap: 0.6rem;
  }
  .group-head { display: flex; flex-direction: column; gap: 0.4rem; }
  .group-title { font-weight: 600; }
  .group-chips { display: flex; flex-wrap: wrap; gap: 0.35rem; }
  .chip {
    border-radius: 999px;
    border: 1px solid rgba(255, 255, 255, 0.3);
    background: transparent;
    color: inherit;
    padding: 0.2rem 0.7rem;
    font-size: 0.85rem;
    cursor: pointer;
  }
  .chip.on { background: rgba(168, 85, 247, 0.35); border-color: rgba(168, 85, 247, 0.8); }
  .group-note { margin: 0; font-size: 0.8rem; opacity: 0.8; }

  .device-card.connected {
    border-color: rgba(34, 197, 94, 0.5);
    box-shadow: 0 0 10px rgba(34, 197, 94, 0.2);
  }

  .device-card.available {
    border-color: rgba(59, 130, 246, 0.5);
  }

  /* Handshaking state: connected at the BLE level, still reading settings. */
  .device-card.connecting {
    border-color: rgba(234, 179, 8, 0.5);
    box-shadow: 0 0 10px rgba(234, 179, 8, 0.15);
  }
  .connecting-status {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-size: 0.85rem;
    opacity: 0.8;
  }
  .spinner {
    width: 0.9rem;
    height: 0.9rem;
    border: 2px solid rgba(255, 255, 255, 0.25);
    border-top-color: rgba(234, 179, 8, 0.9);
    border-radius: 50%;
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin { to { transform: rotate(360deg); } }

  .device-header {
    display: flex;
    flex-direction: column;
    gap: 0.85rem;
    padding: 1.25rem 1.5rem;
  }

  /* Connected card: name → brightness → actions, stacked. */
  .device-name {
    margin: 0;
    font-size: 1.3rem;
    color: white;
  }

  /* Always-visible live brightness slider (applies immediately, no Save). */
  .bat-dim {
    display: flex; align-items: center; gap: 0.5rem; flex-wrap: wrap;
    font-size: 0.85rem; margin: 0.25rem 0 0.5rem; opacity: 0.9;
  }
  .brightness-bar {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    padding: 0;
  }

  .brightness-bar .bri-label {
    font-size: 0.85rem;
    opacity: 0.85;
    min-width: 5rem;
  }

  .brightness-bar .bri-value {
    min-width: 2.5rem;
    text-align: right;
    font-family: monospace;
    font-size: 0.85rem;
    opacity: 0.85;
  }

  .brightness-bar input[type="range"] {
    flex: 1;
    -webkit-appearance: none;
    appearance: none;
    height: 6px;
    border-radius: 3px;
    background: rgba(255, 255, 255, 0.3);
    outline: none;
    cursor: pointer;
  }

  .brightness-bar input[type="range"]::-webkit-slider-thumb {
    -webkit-appearance: none;
    appearance: none;
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #3b82f6;
    cursor: pointer;
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
  }

  .brightness-bar input[type="range"]::-moz-range-thumb {
    width: 20px;
    height: 20px;
    border-radius: 50%;
    background: #3b82f6;
    cursor: pointer;
    border: none;
    box-shadow: 0 2px 4px rgba(0, 0, 0, 0.2);
  }

  .device-info h3 {
    margin: 0 0 0.5rem 0;
    color: white;
  }

  .device-playing { margin: 2px 0; font-size: 0.85rem; opacity: 0.85; }
  /* Found (not connected) cards: name and state on the left, Connect on the right, one row at
     every width; long names and state lines wrap rather than push the button down. */
  .device-header.found-row { flex-direction: row; align-items: center; gap: 0.75rem; padding: 0.9rem 1.25rem; }
  .found-row .device-info { flex: 1; min-width: 0; overflow-wrap: anywhere; }
  .found-row .device-info h3 { margin: 0 0 0.15rem; display: flex; align-items: flex-start; gap: 0.4rem; }
  .found-row .device-actions { flex: none; }
  .link-icon { flex: none; margin-top: 0.2em; opacity: 0.8; }
  .device-id {
    margin: 0.25rem 0;
    font-size: 0.8rem;
    opacity: 0.7;
    font-family: monospace;
  }

  /* One look for every field in a device's settings, whichever panel draws it (LEDs, Connection,
     Behavior, Hardware, Audio, Motion, Power): the same box as the LED pin/count fields. The
     LED panel sets the same values itself. Pin fields sit in a two-column grid with the label
     above (.pin-grid / .stack), like Color Order and Pin. */
  .device-settings :global(:is(input[type=text], input[type=number], input[type=time], select, .pw-input)) {
    box-sizing: border-box;
    padding: 0.45rem 0.55rem;
    border: 1px solid rgba(255, 255, 255, 0.25);
    border-radius: 8px;
    background: rgba(0, 0, 0, 0.25);
    color: #fff;
    font-size: 0.9rem;
  }
  .device-settings :global(:is(input, .pw-input)::placeholder) { color: rgba(255, 255, 255, 0.55); }
  .device-settings :global(.pw-input) { padding-right: 2.4rem; }
  .device-settings :global(.pin-grid) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 0.75rem 1rem; }
  .device-settings :global(.stack) { display: flex; flex-direction: column; gap: 0.25rem; min-width: 0; font-size: 0.85rem; }
  .device-settings :global(.stack > :is(input, select)) { width: 100%; max-width: none; }

  .wifi-err { color: #fca5a5; font-size: 0.82rem; margin: 0.5rem 0 0; }


  .device-actions {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }

  .settings-toggle {
    display: flex; align-items: center; gap: 0.5rem; width: 100%;
    padding: 0.7rem 1rem; background: none; border: 0; border-top: 1px solid rgba(255, 255, 255, 0.1);
    color: #fff; font-size: 1rem; font-weight: 700; text-align: left; cursor: pointer;
  }
  .settings-toggle .tri { display: inline-block; font-size: 0.75rem; transition: transform 0.15s ease; }
  .settings-toggle .tri.open { transform: rotate(90deg); }
  .device-settings.guest { display: flex; flex-direction: column; gap: 0.6rem; }
  .device-settings {
    padding: 0 1rem 1.25rem;
    background: rgba(255, 255, 255, 0.05);
  }

  .info-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
    gap: 0.5rem;
    margin-bottom: 1rem;
    font-size: 0.9rem;
  }

  .ota-progress {
    margin: 1rem 0;
  }

  .progress-bar {
    width: 100%;
    height: 8px;
    background: rgba(255, 255, 255, 0.2);
    border-radius: 4px;
    overflow: hidden;
    margin-top: 0.5rem;
  }

  .progress-fill {
    height: 100%;
    background: linear-gradient(90deg, #10b981, #34d399);
    transition: width 0.3s ease;
  }

  .update-available {
    margin: 1rem 0;
    padding: 1rem;
    background: rgba(34, 197, 94, 0.1);
    border-radius: 8px;
    border: 1px solid rgba(34, 197, 94, 0.3);
  }

  .update-actions {
    display: flex;
    gap: 0.5rem;
    margin-top: 1rem;
  }

  /* Manual "install from a file" */
  .manual-fw {
    margin-top: 1rem;
    padding: 0.75rem 1rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 8px;
  }
  .manual-fw summary {
    cursor: pointer;
    font-weight: 600;
    opacity: 0.9;
  }
  .manual-hint {
    font-size: 0.82rem;
    opacity: 0.7;
    line-height: 1.45;
    margin: 0.6rem 0 0.9rem;
  }
  .manual-fw code {
    background: rgba(255, 255, 255, 0.12);
    padding: 0.02rem 0.28rem;
    border-radius: 4px;
    font-size: 0.9em;
  }
  .file-row {
    display: flex;
    flex-direction: column;
    gap: 0.3rem;
    margin: 0.6rem 0;
    font-size: 0.85rem;
  }
  .file-row span { opacity: 0.9; }
  .file-row em { opacity: 0.6; font-style: normal; }
  .file-row input[type="file"] { font-size: 0.8rem; }
  .file-name {
    font-size: 0.8rem;
    color: #4ade80;
    margin: 0.1rem 0 0.4rem;
    word-break: break-all;
  }
  .fw-channel { display: flex; align-items: center; gap: 0.5rem; font-size: 0.85rem; margin-bottom: 0.4rem; }
  .fw-channel select { padding: 0.3rem 0.5rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15); background: rgba(255,255,255,0.06); color: inherit; }
  .fw-note {
    font-size: 0.82rem;
    line-height: 1.4;
    margin: 0.5rem 0;
  }
  .fw-note.ok { color: #93c5fd; }
  .fw-note.warn { color: #fbbf24; }
  .fw-note.err { color: #f87171; }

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

  .btn.success {
    background: linear-gradient(135deg, #10b981, #059669);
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

  .install-section {
    margin-top: 1.5rem;
    padding: 1.25rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.1);
    border-radius: 12px;
  }
  .install-title {
    margin: 0;
    font-size: 1.2rem;
  }
  .install-intro {
    margin: 0.35rem 0 0.5rem;
    font-size: 0.9rem;
    opacity: 0.75;
  }

  footer {
    text-align: center;
    margin-top: 2rem;
    opacity: 0.7;
    font-size: 0.9rem;
  }

  .build-info {
    margin-top: 0.5rem;
    font-size: 0.8rem;
  }

  .version-btn { background: none; border: 0; color: inherit; font: inherit; cursor: pointer; padding: 0.25rem; }
  .update-msg { margin: 0.35rem 0 0; }
  .build-info code {
    background: rgba(255, 255, 255, 0.1);
    padding: 0.2rem 0.4rem;
    border-radius: 4px;
    font-family: 'Monaco', 'Menlo', 'Ubuntu Mono', monospace;
  }



  @media (max-width: 768px) {
    main {
      padding: 1rem;
    }

    .btn {
      width: 100%;
      max-width: 300px;
    }

    .device-header {
      flex-direction: column;
      gap: 1rem;
      align-items: stretch;
    }
    .device-header.found-row { flex-direction: row; align-items: center; gap: 0.75rem; }
    .found-row .device-actions .btn { width: auto; flex: none; }

    .device-actions {
      justify-content: stretch;
    }

    .device-actions .btn {
      flex: 1;
    }


  }
</style>
