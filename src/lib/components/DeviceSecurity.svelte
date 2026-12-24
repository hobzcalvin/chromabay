<script lang="ts">
  // "Security" on the Connection tab: what apps other than the owner's may do on this device
  // (deviceSecurity.ts, documentation/SECURITY.md). Changing it asks in a dialog, because the
  // first change makes the signed-in account the owner, and a forgotten login locks them out too.
  import { base } from '$app/paths';
  import { readSecurityStatus, setOthersMay, type DeviceInfo } from '$lib/ble';
  import { ACCESS, ACCESS_LEVELS, SECURITY_FEAT, accessName, accessOf, overrideSteps } from '$lib/deviceAccess';
  import { connectedDevices } from '$lib/stores/deviceStore';
  import { authUser, isConfigured } from '$lib/stores/authStore';
  import Modal from './Modal.svelte';

  let { deviceId, deviceInfo, onRemoveOwner }: {
    deviceId: string; deviceInfo: DeviceInfo | null;
    /** Someone else's device: open the dialog that removes its owner. */
    onRemoveOwner?: (buttons?: { btn: number; boot: number }) => void;
  } = $props();

  // From the store, which is re-read right after a change; the card's own copy isn't.
  const info = $derived(($connectedDevices.get(deviceId)?.deviceInfo as DeviceInfo | undefined) ?? deviceInfo);
  const supported = $derived((info?.feat ?? 1) >= SECURITY_FEAT);
  const owned = $derived(info?.sec === 1);
  const access = $derived(accessOf(info));
  const signedIn = $derived(!!$authUser && !$authUser.is_anonymous);

  let others = $state<number | null>(null); // null: not read yet
  let buttons = $state<{ btn: number; boot: number } | undefined>(undefined);
  $effect(() => {
    if (!supported) return;
    void owned; // again when that changes
    readSecurityStatus(deviceId).then((s) => { others = s.sec ? s.lvl : ACCESS.everything; buttons = s; }, () => {});
  });

  let open = $state(false);
  let picked = $state<number>(ACCESS.everything);
  let busy = $state(false);
  let error = $state('');
  const claiming = $derived(!owned && picked < ACCESS.everything);

  function change() { picked = others ?? ACCESS.everything; error = ''; open = true; }

  async function save() {
    busy = true;
    error = '';
    try {
      await setOthersMay(deviceId, picked);
      others = picked;
      open = false;
    } catch (e: any) {
      error = e?.message ?? String(e);
    } finally {
      busy = false;
    }
  }
</script>

<h5>Security</h5>
{#if !supported}
  <p class="hint">Update the firmware (Hardware tab) to choose what other people can do on this device.</p>
{:else if access < ACCESS.everything}
  <p class="hint">
    This device belongs to someone else, or to an account you’re not signed in to. You can use it up to
    <strong>{accessName(access)}</strong>{access < ACCESS.settings ? ', so its settings aren’t shown' : ''}.
  </p>
  <div><button type="button" class="btn" onclick={() => onRemoveOwner?.(buttons)}>Remove its owner…</button></div>
{:else}
  <div class="row">
    <span class="lbl">Others can</span>
    <button type="button" class="btn" aria-haspopup="dialog" disabled={others === null} onclick={change}>
      {others === null ? '…' : accessName(others)}<span aria-hidden="true">&nbsp;▾</span>
    </button>
  </div>
  <p class="hint">
    {#if others === ACCESS.everything}Any ChromaBay app in range can use this device and update its firmware. It has no owner.
    {:else if others === ACCESS.nothing}Only your account can use it.
    {:else if others !== null}It’s yours. Other apps get no further than that.{/if}
  </p>
{/if}

{#if open}
  <Modal title="What can others do?" {busy} onCancel={() => (open = false)}>
    <div class="levels" role="radiogroup" aria-label="Others can">
      {#each ACCESS_LEVELS as l (l.value)}
        <label class:on={picked === l.value}>
          <input type="radio" name="others-can" value={l.value} bind:group={picked} disabled={busy} />
          <span><strong>{l.name}</strong><small>{l.what}</small></span>
        </label>
      {/each}
    </div>
    {#if picked === ACCESS.everything}
      {#if owned}<p>It will have no owner. Any ChromaBay app in range can use it, or make it their own.</p>{/if}
    {:else if claiming && !signedIn}
      <p class="warn">
        {#if isConfigured}<a href="{base}/settings">Sign in</a> first: the device will belong to your account.
        {:else}This needs an account, which this copy of the app isn’t set up for.{/if}
      </p>
    {:else if claiming}
      <p>
        The device will belong to <strong class="sentry-mask">{$authUser?.email ?? $authUser?.id}</strong>.
        Your other phones and browsers need an up-to-date app signed in to it.
      </p>
      <p class="warn"><strong>If you lose that login, you lose control of this device</strong> until you remove its owner by hand:</p>
      <ul>{#each overrideSteps(buttons) as s (s)}<li>{s}</li>{/each}</ul>
      <p>Anyone who can reach the device can do that too. Realtime streaming and Play together, if on, stay open to everyone on the same WiFi.</p>
    {/if}
    {#if error}<p class="err" role="alert">{error}</p>{/if}
    {#snippet actions()}
      <button type="button" disabled={busy} onclick={() => (open = false)}>Cancel</button>
      <button type="button" class="go" disabled={busy || picked === others || (claiming && !signedIn)} onclick={save}>
        {busy ? 'Saving…' : claiming ? 'Make it mine' : 'Save'}
      </button>
    {/snippet}
  </Modal>
{/if}

<style>
  /* As the panel's own sections and controls (DeviceSettingsPanel). */
  h5 { margin: 0.8rem 0 0; font-size: 0.9rem; font-weight: 700; padding-top: 0.6rem; border-top: 1px solid rgba(255,255,255,0.1); }
  .row { display: flex; align-items: center; gap: 0.75rem; font-size: 0.85rem; }
  .lbl { opacity: 0.8; }
  .hint { margin: 0; font-size: 0.82rem; opacity: 0.7; }
  .btn {
    padding: 0.4rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.25);
    background: rgba(255,255,255,0.06); color: #fff; font-size: 0.85rem; font-weight: 600; cursor: pointer;
  }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .levels { display: flex; flex-direction: column; gap: 0.35rem; margin-bottom: 0.9rem; }
  .levels label {
    display: flex; gap: 0.6rem; align-items: flex-start; padding: 0.5rem 0.65rem; border-radius: 10px; cursor: pointer;
    border: 1px solid rgba(255,255,255,0.12);
  }
  .levels label.on { border-color: #4f8cff; background: rgba(79,140,255,0.15); }
  .levels input { margin: 0.2rem 0 0; flex: none; }
  .levels span { display: flex; flex-direction: column; }
  .levels small { opacity: 0.75; font-size: 0.8rem; }
</style>
