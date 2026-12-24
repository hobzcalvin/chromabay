<script lang="ts">
  // Before firmware the device wouldn't take by itself: unsigned, or older than what it runs. From
  // SECURITY_FEAT on, someone has to be at the device; this shows how and waits for it. It outlives
  // the connection, since the steps switch the power off and on.
  import { readSecurityStatus } from '$lib/ble';
  import { overrideSteps } from '$lib/deviceAccess';
  import { connectedDevices } from '$lib/stores/deviceStore';
  import Modal from './Modal.svelte';

  export interface FirmwareAsk {
    deviceId: string; name: string;
    unsigned: boolean;
    from?: string; to?: string | null;   // versions, when it's a downgrade
    needsOverride: boolean;
    install: () => void;
  }
  let { ask, onClose }: { ask: FirmwareAsk; onClose: () => void } = $props();

  const connected = $derived($connectedDevices.has(ask.deviceId));
  let opened = $state(false);
  let buttons = $state<{ btn: number; boot: number } | undefined>(undefined);
  const ready = $derived(connected && (opened || !ask.needsOverride));

  $effect(() => {
    if (!ask.needsOverride || !connected) { opened = false; return; }
    let stop = false, timer: ReturnType<typeof setTimeout>;
    const look = async () => {
      try { const s = await readSecurityStatus(ask.deviceId); if (!stop) { buttons = s; opened = s.ovr > 0; } } catch { /* again */ }
      if (!stop) timer = setTimeout(look, 1500);
    };
    void look();
    return () => { stop = true; clearTimeout(timer); };
  });
</script>

<Modal title={ask.unsigned ? 'Install unsigned firmware?' : 'Install older firmware?'} onCancel={onClose}>
  {#if ask.unsigned}
    <p class="warn">Nothing checks where this file came from. A wrong or damaged one can leave {ask.name} needing a USB cable to recover.</p>
  {:else}
    <p>
      {ask.name} runs <strong>{ask.from ?? 'a newer version'}</strong>;
      this is {#if ask.to}<strong>{ask.to}</strong>{:else}a version from before versions were marked{/if}.
      Older firmware may lack fixes and settings you use, and may not know the device has an owner.
    </p>
  {/if}
  {#if ask.needsOverride}
    <p>The device only takes it if someone is there:</p>
    <ul>{#each overrideSteps(buttons) as s (s)}<li>{s}</li>{/each}</ul>
    <p role="status" class:ok-note={ready}>
      {#if ready}✓ The device is ready.
      {:else if !connected}Waiting for {ask.name} to come back. If it doesn’t by itself, close this and connect to it, then start again.
      {:else}Its lights flash three times when it’s done.{/if}
    </p>
  {/if}
  {#snippet actions()}
    <button type="button" onclick={onClose}>Cancel</button>
    <button type="button" class="danger" disabled={!ready} onclick={() => { onClose(); ask.install(); }}>Install</button>
  {/snippet}
</Modal>
