<script lang="ts">
  // The device's push buttons (firmware feat >= 17): add as many as you like, each on its own
  // GPIO, each with an action per gesture. Applies as you change it: every change sends the whole
  // setup, and the device answers with what it took on.
  import { saveStart, saveDone, saveFail, type SaveToken } from '$lib/saveIndicator';
  import { readButtons, writeButtons, isFourWireChipset, isNetworkChipset, isUsbMatrixChipset, type LedStripConfig } from '$lib/ble';
  import {
    BUTTON_ACTIONS, ACT_BRI_DOWN, ACT_BRI_UP, GAP_DEFAULT, GAP_MIN, GAP_MAX, defaultActions,
    type ButtonActions, type ButtonsStatus,
  } from '$lib/buttons';
  import { gpioChoices, buttonPinNote } from '$lib/gpio';

  let { deviceId, chip, strips = [], rev = 0 }: {
    deviceId: string; chip?: string;
    /** The LED strips, to keep buttons off their pins. */
    strips?: LedStripConfig[];
    /** Changes when something else rewrote the buttons: read them again. */
    rev?: number;
  } = $props();

  // pin null = just added, no pin chosen yet: it goes to the device once it has one.
  type Row = { id: number; pin: number | null; act: ButtonActions; problem?: string };
  let nextId = 0;
  let rows = $state<Row[]>([]);
  let gap = $state(GAP_DEFAULT);
  let max = $state(24);
  let off = $state<number[]>([]);
  let phase = $state<'loading' | 'ready' | 'failed'>('loading');

  $effect(() => {
    void rev;
    const id = deviceId;
    let stop = false;
    phase = 'loading';
    readButtons(id).then((s) => {
      if (stop) return;
      rows = s.buttons.map((b) => ({ id: nextId++, pin: b.pin, act: b.act }));
      gap = s.gap; max = s.max; off = s.off;
      phase = 'ready';
    }).catch((e) => {
      if (stop) return;
      console.warn('[buttons] read failed', e);
      phase = 'failed';
    });
    return () => { stop = true; };
  });

  const ledPins = $derived(new Set(strips.flatMap((s) =>
    isNetworkChipset(s.chipset) ? [] : isUsbMatrixChipset(s.chipset) ? [19, 20]
      : [s.pin, ...(isFourWireChipset(s.chipset) && s.clockPin !== undefined ? [s.clockPin] : [])])));
  const gpios = $derived(gpioChoices(chip));
  function takenBy(pin: number, row: Row): string {
    if (ledPins.has(pin)) return ' (LEDs)';
    const i = rows.findIndex((r) => r !== row && r.pin === pin);
    return i >= 0 ? ` (button ${i + 1})` : '';
  }

  // One write at a time; changes made meanwhile go out together in the next one.
  let dirty = false, sending = false;
  let tok: SaveToken = 0;
  function changed() { tok = saveStart(); dirty = true; void pump(); }
  async function pump() {
    if (sending) return;
    sending = true;
    while (dirty) {
      dirty = false;
      const sent = rows.filter((r) => r.pin !== null);
      const pins = sent.map((r) => r.pin);
      try {
        const s: ButtonsStatus = await writeButtons(deviceId, { gap, buttons: sent.map((r) => ({ pin: r.pin!, act: [...r.act] })) });
        off = s.off;
        let refused = false;
        sent.forEach((r, i) => {
          if (r.pin !== pins[i]) return; // changed again since
          const ok = s.buttons.some((b) => b.pin === r.pin);
          if (ok) { r.problem = undefined; return; }
          if (r.problem) return; // already said so; this change was to something else
          r.problem = `Not used: ${s.note || 'the device refused this pin'}.`;
          refused = true;
        });
        if (dirty) continue;
        if (refused) saveFail(tok, s.note || 'The device refused this pin.');
        else saveDone(tok);
      } catch (e: any) {
        if (!dirty) saveFail(tok, 'Couldn’t reach the device: ' + (e?.message ?? e));
      }
    }
    sending = false;
  }

  function add() { rows.push({ id: nextId++, pin: null, act: defaultActions(rows.length) }); }
  function remove(row: Row) {
    rows = rows.filter((r) => r.id !== row.id);
    if (row.pin !== null) changed();
  }
  const GESTURES = ['Click', 'Double click', 'Long press'];
  const usesDouble = $derived(rows.some((r) => r.act[1] !== 0));
</script>

{#if phase === 'loading'}
  <p class="hint">Reading buttons…</p>
{:else if phase === 'failed'}
  <p class="hint warn">Couldn’t read this device’s buttons. Close and reopen its settings to try again.</p>
{:else}
  <div class="buttons">
    {#each rows as row, i (row.id)}
      <fieldset class="button">
        <legend>Button {i + 1}</legend>
        <div class="rows">
          <label class="line">
            <span>Pin</span>
            <select value={row.pin ?? ''} onchange={(e) => { row.pin = +e.currentTarget.value; row.problem = undefined; changed(); }}>
              {#if row.pin === null}<option value="" disabled>Choose a pin</option>{/if}
              {#if row.pin !== null && !gpios.includes(row.pin)}<option value={row.pin}>GPIO {row.pin}</option>{/if}
              {#each gpios as g}
                {@const by = takenBy(g, row)}
                <option value={g} disabled={!!by && g !== row.pin}>GPIO {g}{by}</option>
              {/each}
            </select>
          </label>
          {#each GESTURES as gesture, slot}
            <label class="line">
              <span>{gesture}</span>
              <select value={row.act[slot]} onchange={(e) => { row.act[slot] = +e.currentTarget.value; if (row.pin !== null) changed(); }}>
                {#each BUTTON_ACTIONS as a (a.value)}<option value={a.value}>{a.label}</option>{/each}
              </select>
            </label>
          {/each}
        </div>
        {#if row.act[2] === ACT_BRI_DOWN || row.act[2] === ACT_BRI_UP}
          <p class="hint">Keeps going while you hold it.</p>
        {/if}
        {#if row.problem}
          <p class="hint warn">{row.problem}</p>
        {:else if row.pin !== null && off.includes(row.pin)}
          <p class="hint warn">Off: the LEDs use GPIO {row.pin} too. Move one of them.</p>
        {:else if row.pin !== null && buttonPinNote(chip, row.pin)}
          <p class="hint">{buttonPinNote(chip, row.pin)}</p>
        {/if}
        <button type="button" class="link-btn" onclick={() => remove(row)}>Remove button {i + 1}</button>
      </fieldset>
    {/each}

    <button type="button" class="btn" onclick={add} disabled={rows.length >= max}>Add Button</button>
    <p class="hint">Wire each button between its pin and ground (GND).</p>

    {#if usesDouble}
      <label class="speed">
        <span class="row"><span>Double-click speed</span><b>{(gap / 1000).toFixed(2)} s</b></span>
        <input type="range" min={GAP_MIN} max={GAP_MAX} step="50" value={gap}
          oninput={(e) => (gap = +e.currentTarget.value)} onchange={changed} />
      </label>
      <p class="hint">The longest pause between the two clicks. A single click waits this long before it acts, unless that button’s double click is set to Nothing.</p>
    {/if}
  </div>
{/if}

<style>
  .buttons { display: flex; flex-direction: column; gap: 0.75rem; }
  .button {
    display: flex; flex-direction: column; gap: 0.6rem; margin: 0; min-width: 0;
    padding: 0.5rem 0.8rem 0.7rem; border: 1px solid rgba(255,255,255,0.15); border-radius: 10px;
  }
  /* One row per setting: side by side, a phone cuts "Brightness down / cycle" to look like
     "Brightness down". */
  .rows { display: flex; flex-direction: column; gap: 0.45rem; }
  .line { display: grid; grid-template-columns: 6.2rem minmax(0, 1fr); align-items: center; gap: 0.6rem; font-size: 0.85rem; }
  .line > select { width: 100%; max-width: 20rem; }
  legend { padding: 0 0.35rem; font-size: 0.85rem; font-weight: 700; }
  .btn {
    align-self: flex-start; padding: 0.5rem 1.4rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.9rem; font-weight: 600; cursor: pointer;
  }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .link-btn { align-self: flex-start; background: none; border: 0; padding: 0; color: #fca5a5; font-size: 0.82rem; text-decoration: underline; cursor: pointer; }
  .speed { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; }
  .row { display: flex; justify-content: space-between; }
  .row b { font-weight: 600; font-variant-numeric: tabular-nums; }
  input[type=range] { width: 100%; height: 2rem; accent-color: #4f8cff; }
  .hint { font-size: 0.82rem; opacity: 0.7; margin: 0; }
  .hint.warn { color: #fca5a5; opacity: 0.95; }
</style>
