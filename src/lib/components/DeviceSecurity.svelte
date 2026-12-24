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

  let confirming = $state(false);
  let busy = $state(false);
  let error = $state('');
  let buttonPin = $state<number | undefined>(undefined);

  $effect(() => {
    if (!supported) return;
    readSecurityStatus(deviceId).then((s) => { buttonPin = s.btn; }, () => {});
  });

  async function set(on: boolean) {
    busy = true;
    error = '';
    try {
      await setDeviceSecured(deviceId, on);
      confirming = false;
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
{:else if secured}
  <p class="hint"><strong>Secured.</strong> Only apps signed in to the account that secured it can control this device or change its firmware.</p>
  <p class="hint">Can't sign in any more? On the device: {resetSteps(buttonPin)}</p>
  <button type="button" class="btn" disabled={busy} onclick={() => set(false)}>{busy ? 'Working…' : 'Stop securing'}</button>
{:else}
  <p class="hint">Right now any ChromaBay app in range can control this device, or replace its firmware. Secure it, and only apps signed in to your account can.</p>
  {#if !signedIn}
    {#if isConfigured}
      <p class="hint"><a href="{base}/settings">Sign in</a> to secure this device.</p>
    {:else}
      <p class="hint">Securing a device needs an account, which this copy of the app isn't set up for.</p>
    {/if}
  {:else if !confirming}
    <button type="button" class="btn" onclick={() => { confirming = true; error = ''; }}>Secure this device…</button>
  {:else}
    <div class="confirm">
      <p class="hint warn"><strong>If you lose your login, you lose control of this device</strong> until you reset it by hand.</p>
      <p class="hint">Signed in as <strong class="sentry-mask">{$authUser?.email ?? $authUser?.id}</strong>. Every phone or computer you want to use it from needs an up-to-date app, signed in to this account.</p>
      <p class="hint">To reset it: {resetSteps(buttonPin)} That only removes the lock. Anyone who can reach the device can do it, so keep that in mind where it's on show.</p>
      <p class="hint">Realtime streaming and Play together have no login of their own: if they're on, others on the same WiFi can still send pictures to it.</p>
      <div class="actions">
        <button type="button" class="btn primary" disabled={busy} onclick={() => set(true)}>{busy ? 'Securing…' : 'Secure it'}</button>
        <button type="button" class="btn" disabled={busy} onclick={() => (confirming = false)}>Cancel</button>
      </div>
    </div>
  {/if}
{/if}
{#if error}<p class="hint err" role="alert">{error}</p>{/if}

<style>
  /* As the panel's own sections (DeviceSettingsPanel). */
  h5 { margin: 0.8rem 0 0; font-size: 0.9rem; font-weight: 700; padding-top: 0.6rem; border-top: 1px solid rgba(255,255,255,0.1); }
  .hint { margin: 0; font-size: 0.8rem; line-height: 1.45; opacity: 0.75; }
  .hint.warn { color: #fcd34d; opacity: 1; }
  .hint.err { color: #fca5a5; opacity: 1; }
  .confirm { display: flex; flex-direction: column; gap: 0.6rem; }
  .actions { display: flex; gap: 0.75rem; }
  .btn {
    align-self: flex-start; padding: 0.5rem 1.4rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.9rem; font-weight: 600; cursor: pointer;
  }
  .btn.primary { background: #4f8cff; border-color: #4f8cff; }
  .btn:disabled { opacity: 0.55; cursor: default; }
  a { color: #8ab4ff; }
</style>
