<script lang="ts">
  // Removing a device's owner without their login: someone at the device opens its override, then
  // this app asks. The dialog outlives the connection, since the steps switch the power off and on.
  import { removeDeviceOwner } from '$lib/ble';
  import { OVERRIDE_STEPS } from '$lib/deviceAccess';
  import type { OwnerReset } from '$lib/stores/ownerResetStore';
  import Modal from './Modal.svelte';

  let { target, onClose }: { target: OwnerReset; onClose: () => void } = $props();
  let busy = $state(false);
  let error = $state('');

  async function remove() {
    busy = true;
    error = '';
    try {
      await removeDeviceOwner(target.deviceId, target.connect);
      onClose();
    } catch (e: any) {
      error = e?.message ?? String(e);
    } finally {
      busy = false;
    }
  }
</script>

<Modal title="Remove the owner of {target.name}?" {busy} onCancel={onClose}>
  <p>For a device whose owner can’t sign in any more.</p>
  <p>{OVERRIDE_STEPS}</p>
  <p>Within 10 minutes of that, press Remove owner. Its patterns and settings stay.</p>
  {#if error}<p class="err" role="alert">{error}</p>{/if}
  {#snippet actions()}
    <button type="button" disabled={busy} onclick={onClose}>Cancel</button>
    <button type="button" class="danger" disabled={busy} onclick={remove}>{busy ? 'Removing…' : 'Remove owner'}</button>
  {/snippet}
</Modal>
