<script lang="ts">
  // "Security" on the Connection tab: secure the device for the signed-in account, so other apps
  // can't use it (deviceSecurity.ts, documentation/SECURITY.md). Securing asks first, because a
  // forgotten login locks the owner out too.
  import { base } from '$app/paths';
  import { readSecurityStatus, setDeviceSecured, type DeviceInfo } from '$lib/ble';
  import { SECURITY_FEAT, resetSteps } from '$lib/deviceSecurity';
  import { connectedDevices } from '$lib/stores/deviceStore';
  import { authUser, isConfigured } from '$lib/stores/authStore';

  let { deviceId, deviceInfo }: { deviceId: string; deviceInfo: DeviceInfo | null } = $props();

  // From the store, which is re-read right after a change; the card's own copy isn't.
  const info = $derived(($connectedDevices.get(deviceId)?.deviceInfo as DeviceInfo | undefined) ?? deviceInfo);
  const supported = $derived((info?.feat ?? 1) >= SECURITY_FEAT);
  const secured = $derived(info?.sec === 1);
  const signedIn = $derived(!!$authUser && !$authUser.is_anonymous);

  // What's picked in the switch, until it's applied or cancelled; null = as the device is.
  let picked = $state<boolean | null>(null);
  const wantSecured = $derived(picked ?? secured);
  const changing = $derived(wantSecured !== secured);
  let busy = $state(false);
  let error = $state('');
  let buttonPin = $state<number | undefined>(undefined);

  $effect(() => {
    if (!supported) return;
    readSecurityStatus(deviceId).then((s) => { buttonPin = s.btn; }, () => {});
  });

  function choose(on: boolean) { picked = on; error = ''; }

  async function apply() {
    busy = true;
    error = '';
    try {
      await setDeviceSecured(deviceId, wantSecured);
      picked = null;
    } catch (e: any) {
      error = e?.message ?? String(e);
    } finally {
      busy = false;
    }
  }
</script>

<h5>Security</h5>
{#if !supported}
  <p class="hint">Update the firmware (Hardware tab) to be able to secure this device.</p>
{:else}
  <div class="field">
    <span class="lbl">Who can control it</span>
    <div class="seg" role="group" aria-label="Who can control it">
      <button type="button" class:on={!wantSecured} aria-pressed={!wantSecured} disabled={busy} onclick={() => choose(false)}>Anyone</button>
      <button type="button" class:on={wantSecured} aria-pressed={wantSecured} disabled={busy} onclick={() => choose(true)}>Only my account</button>
    </div>
  </div>
  {#if !changing}
    <p class="hint">
      {#if secured}Only apps signed in to the account that secured it can control this device or change its firmware. Can't sign in any more? On the device: {resetSteps(buttonPin)}
      {:else}Any ChromaBay app in range can control this device or replace its firmware.{/if}
    </p>
  {:else if !wantSecured}
    <p class="hint">Any ChromaBay app in range will be able to control this device or replace its firmware.</p>
  {:else if !signedIn}
    <p class="hint">
      {#if isConfigured}<a href="{base}/settings">Sign in</a> first: the device is secured to your account.
      {:else}This needs an account, which this copy of the app isn't set up for.{/if}
    </p>
  {:else}
    <p class="hint warn"><strong>If you lose your login, you lose control of this device</strong> until you reset it by hand: {resetSteps(buttonPin)}</p>
    <p class="hint">
      Only up-to-date apps signed in as <strong class="sentry-mask">{$authUser?.email ?? $authUser?.id}</strong> will be able to use it.
      Anyone who can reach the device can reset it. Realtime streaming and Play together, if on, stay open to others on the same WiFi.
    </p>
  {/if}
  {#if changing}
    <div class="save-bar">
      {#if !wantSecured || signedIn}
        <button type="button" class="btn primary" disabled={busy} onclick={apply}>{busy ? 'Working…' : wantSecured ? 'Secure this device' : 'Let anyone control it'}</button>
      {/if}
      <button type="button" class="btn" disabled={busy} onclick={() => choose(secured)}>Cancel</button>
    </div>
  {/if}
{/if}
{#if error}<p class="hint err" role="alert">{error}</p>{/if}

<style>
  /* As the panel's own sections and controls (DeviceSettingsPanel). */
  h5 { margin: 0.8rem 0 0; font-size: 0.9rem; font-weight: 700; padding-top: 0.6rem; border-top: 1px solid rgba(255,255,255,0.1); }
  .field { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; }
  .lbl { opacity: 0.8; }
  .seg { display: inline-flex; }
  .seg button {
    padding: 0.4rem 0.9rem; border: 1px solid rgba(255,255,255,0.25); border-left-width: 0;
    background: rgba(255,255,255,0.06); color: #fff; font-size: 0.85rem; font-weight: 600; cursor: pointer;
  }
  .seg button:first-child { border-left-width: 1px; border-radius: 8px 0 0 8px; }
  .seg button:last-child { border-radius: 0 8px 8px 0; }
  .seg button.on { background: #4f8cff; border-color: #4f8cff; }
  .seg button.on + button { border-left-color: #4f8cff; }
  .hint { margin: 0; font-size: 0.82rem; opacity: 0.7; }
  .hint.warn { color: #fcd34d; opacity: 1; }
  .hint.err { color: #fca5a5; opacity: 1; }
  .save-bar { display: flex; align-items: center; gap: 0.75rem; border-top: 1px solid rgba(255,255,255,0.12); padding-top: 0.6rem; }
  .btn {
    padding: 0.5rem 1.4rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.9rem; font-weight: 600; cursor: pointer;
  }
  .btn.primary { background: #4f8cff; border-color: #4f8cff; }
  .btn:disabled { opacity: 0.55; cursor: default; }
  a { color: #8ab4ff; }
</style>
