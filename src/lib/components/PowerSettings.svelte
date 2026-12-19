<script lang="ts">
  import { saveStart, saveDone, saveFail, type SaveToken } from '$lib/saveIndicator';
  // Battery and the status light. Applies as you change it (like Audio / Motion); the device
  // saves each change. The battery reading refreshes every second.
  import {
    readPowerStatus, writePowerSettings, STATUS_LED_EVENTS,
    type PowerStatus, type PowerSettingsPatch,
  } from '$lib/ble';
  import { gpioChoices, isInputOnly } from '$lib/gpio';

  let { deviceId, chip }: { deviceId: string; chip?: string } = $props();

  let status = $state<PowerStatus | null>(null);
  let loaded = $state(false);
  let note = $state('');
  let noteErr = $state(false);

  let bpin = $state(-1), bdiv = $state(2000), bcal = $state(0), pg = $state(-1), stpin = $state(-1);
  let blow = $state(15), boff = $state(3), bsave = $state(true);
  let sled = $state(-1), sledm = $state(31), sledb = $state(255);
  let maxma = $state(0), ledma = $state(55), bres = $state(0);

  const gpios = $derived(gpioChoices(chip));

  function apply(s: PowerStatus) {
    bpin = s.bpin; bdiv = s.bdiv; bcal = s.bcal; pg = s.pg; stpin = s.stpin ?? -1;
    blow = s.blow; boff = s.boff; bsave = s.bsave === 1;
    sled = s.sled; sledm = s.sledm; sledb = s.sledb;
    maxma = s.maxma ?? 0; ledma = s.ledma ?? 55; bres = s.bres ?? 0;
  }

  $effect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (stop) return;
      const s = await readPowerStatus(deviceId).catch(() => null);
      if (s && !stop) status = s;
      timer = setTimeout(poll, 1000);
    };
    readPowerStatus(deviceId).then((s) => {
      if (stop) return;
      status = s;
      if (s) apply(s);
      loaded = true;
      timer = setTimeout(poll, 1000);
    });
    return () => { stop = true; clearTimeout(timer); };
  });

  let pending: PowerSettingsPatch = {};
  let sending = false;
  let lastSent = 0;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTok: SaveToken = 0;
  function send(patch: PowerSettingsPatch) { saveTok = saveStart(); pending = { ...pending, ...patch }; void pump(); }
  async function pump() {
    if (sending || Object.keys(pending).length === 0) return;
    sending = true;
    // Each change is a flash write on the device, so sliders send at most ~3 a second.
    const wait = 300 - (Date.now() - lastSent);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const p = pending;
    pending = {};
    try {
      await writePowerSettings(deviceId, p);
      if (p.id) { note = 'Look for the blinking light'; noteErr = false; }
      if (!Object.keys(pending).length) saveDone(saveTok);
    } catch (e: any) {
      saveFail(saveTok, 'Couldn’t reach the device: ' + (e?.message ?? e));
    }
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { if (!noteErr) note = ''; }, 2500);
    lastSent = Date.now();
    sending = false;
    void pump();
  }

  const hasBattery = $derived(bpin >= 0);
  const pctShown = $derived(status && status.pct >= 0 ? Math.round(status.pct) : null);
  const batColor = $derived(pctShown == null ? '#9ca3af' : pctShown <= blow ? '#f87171' : pctShown <= 35 ? '#fbbf24' : '#4ade80');
  function toggleEvent(bit: number) { sledm ^= bit; send({ sledm }); }
</script>

<div class="power">
  {#if !loaded}
    <p class="hint">Reading power settings…</p>
  {:else if !status}
    <p class="hint">This device's firmware doesn't support battery or status-light settings.</p>
  {:else}
    <h4>Battery</h4>
    {#if hasBattery}
      <div class="battery">
        <div class="cell" aria-label="Battery level">
          <div class="fill" style:width={`${pctShown ?? 0}%`} style:background={batColor}></div>
          <span>{pctShown == null ? '—' : `${pctShown}%`}</span>
        </div>
        <div class="facts">
          <div>{status.state}</div>
          <div class="small">{status.v > 0 ? `${status.v.toFixed(2)} V` : ''}{status.vraw && status.usb === 0 && Math.abs(status.vraw - status.v) > 0.01 ? ` (${status.vraw.toFixed(2)} V under load)` : ''}{status.usb === 1 ? ' · USB power' : status.usb === 0 ? ' · no USB' : ''}{status.cap < 255 ? ` · LEDs limited to ${Math.round(status.cap / 2.55)}%` : ''}</div>
        </div>
      </div>
      {#if status.usb === 1}
        <p class="help">On USB the reading is the charger's voltage, so the percentage only means much on battery. The red light shows charging (it goes out when full).</p>
      {/if}

      <label class="switch">
        <input type="checkbox" checked={bsave} onchange={(e) => { bsave = e.currentTarget.checked; send({ bsave: bsave ? 1 : 0 }); }} />
        <span>Battery saver</span>
      </label>
      {#if bsave}
        <div class="slider">
          <div class="row"><span class="lbl">Start dimming below</span><b>{blow}%</b></div>
          <input type="range" min="0" max="50" step="1" value={blow}
            oninput={(e) => { blow = +e.currentTarget.value; send({ blow }); }} />
        </div>
        <div class="slider">
          <div class="row"><span class="lbl">Turn the LEDs off at</span><b>{boff}%</b></div>
          <input type="range" min="0" max="20" step="1" value={boff}
            oninput={(e) => { boff = +e.currentTarget.value; send({ boff }); }} />
        </div>
        <p class="help">On battery, below the first level the brightness setting itself is turned down gradually (to a quarter, and almost nothing in the last two percent), so the slider shows it and you can turn it straight back up: any change you make while it's dimmed is yours, and it won't dim again until it's been on USB. Plugging in USB puts your brightness back. At the second level the LEDs fade out and their power switches off, so the cell isn't run flat. The board then sleeps, using about what it does switched off.</p>
        <p class="help"><b>To get the LEDs back:</b> plug in USB (they come straight back, and it charges), or switch the power off and on: if the battery has recovered a little it runs again until the saver steps in; if it's truly empty the status light blinks twice and it stays asleep. Turning the saver off here removes all of this.</p>
      {/if}
    {:else}
      <p class="hint">No battery monitor set up. Choose the pin wired to the battery divider under Advanced below.</p>
    {/if}

    <h4>Current limit</h4>
    <label class="switch">
      <input type="checkbox" checked={maxma > 0} onchange={(e) => { maxma = e.currentTarget.checked ? (status?.board ? 1800 : 850) : 0; send({ maxma }); }} />
      <span>Limit the LEDs' current <i>WLED's “ABL”</i></span>
    </label>
    {#if maxma > 0}
      <div class="slider">
        <div class="row"><span class="lbl">Maximum</span><b>{(maxma / 1000).toFixed(2)} A</b></div>
        <input type="range" min="200" max="10000" step="50" value={maxma}
          oninput={(e) => { maxma = +e.currentTarget.value; send({ maxma }); }} />
      </div>
      <label class="pin"><span class="lbl">One LED at full white <i>mA (WS2812: 55; 12 V and “eco” LEDs: less)</i></span>
        <input type="number" min="1" max="255" step="1" value={ledma}
          onchange={(e) => { ledma = Math.max(1, Math.min(255, Math.round(+e.currentTarget.value || 55))); send({ ledma }); }} /></label>
      <p class="help">Now about {(status.ma / 1000).toFixed(2)} A{status.abl < 255 ? ` — limiting brightness to ${Math.round(status.abl / 2.55)}%` : ''}. Bright, white frames are dimmed just enough to stay under the maximum, so the power supply (on the controller board, its 2 A boost converter) isn't overloaded.</p>
    {/if}

    <h4>Status light</h4>
    {#if sled >= 0}
      <p class="help">Dark normally. It answers briefly when something happens:</p>
      <div class="events">
        {#each STATUS_LED_EVENTS as ev (ev.bit)}
          <label class="switch small">
            <input type="checkbox" checked={(sledm & ev.bit) !== 0} onchange={() => toggleEvent(ev.bit)} />
            <span>{ev.label} <i>{ev.help}</i></span>
          </label>
        {/each}
      </div>
      <div class="slider">
        <div class="row"><span class="lbl">Brightness</span><b>{Math.round(sledb / 2.55)}%</b></div>
        <input type="range" min="1" max="255" step="1" value={sledb}
          oninput={(e) => { sledb = +e.currentTarget.value; send({ sledb }); }} />
      </div>
      <button type="button" class="btn small" onclick={() => send({ id: 1 })}>Blink it (find this device)</button>
    {:else}
      <p class="hint">No status light set up. Choose its pin under Advanced below.</p>
    {/if}

    <details class="advanced">
      <summary>Advanced (pins)</summary>
      <label class="pin"><span class="lbl">Battery sense pin <i>ADC, through a divider</i></span>
        <select value={bpin} onchange={(e) => { bpin = +e.currentTarget.value; send({ bpin }); }}>
          <option value={-1}>none</option>
          {#each gpios as g}<option value={g}>GPIO {g}</option>{/each}
        </select></label>
      {#if bpin >= 0}
        <label class="pin"><span class="lbl">Divider ratio <i>battery volts ÷ pin volts</i></span>
          <input type="number" min="1" max="20" step="0.01" value={(bdiv / 1000).toFixed(2)}
            onchange={(e) => { bdiv = Math.round((parseFloat(e.currentTarget.value) || 2) * 1000); send({ bdiv }); }} /></label>
        <label class="pin"><span class="lbl">Calibration <i>mV added to the reading</i></span>
          <input type="number" min="-1000" max="1000" step="10" value={bcal}
            onchange={(e) => { bcal = Math.round(parseFloat(e.currentTarget.value) || 0); send({ bcal }); }} /></label>
      {/if}
      {#if bpin >= 0}
        <label class="switch small">
          <input type="checkbox" checked={bres === 0} onchange={(e) => { bres = e.currentTarget.checked ? 0 : (status?.bresm || 100); send({ bres }); }} />
          <span>Measure the battery's resistance <i>{status.bresm} mΩ{bres === 0 ? (status.bresn ? `, from ${status.bresn} load step${status.bresn > 1 ? 's' : ''}` : ', not measured yet this run') : ''}</i></span>
        </label>
        {#if bres > 0}
          <label class="pin"><span class="lbl">Battery resistance <i>mΩ</i></span>
            <input type="number" min="1" max="1000" step="10" value={bres}
              onchange={(e) => { bres = Math.max(1, Math.min(1000, Math.round(+e.currentTarget.value || 100))); send({ bres }); }} /></label>
        {/if}
        <p class="help">Under load a battery reads lower than its charge. The level shown, the dimming and the cutoff use the voltage with that sag added back. The board measures the sag itself whenever the LED load jumps (power-on, pattern or brightness changes), so it adapts to any battery and LEDs. Whatever it measures, the LEDs also switch off if the battery itself drops under 3.3 V.</p>
      {/if}
      <label class="pin"><span class="lbl">USB-power pin <i>charger “power good”, low = USB</i></span>
        <select value={pg} onchange={(e) => { pg = +e.currentTarget.value; send({ pg }); }}>
          <option value={-1}>none</option>
          {#each gpios as g}<option value={g}>GPIO {g}</option>{/each}
        </select></label>
      <label class="pin"><span class="lbl">Charge status pin <i>charger STAT / CHRG, low = charging</i></span>
        <select value={stpin} onchange={(e) => { stpin = +e.currentTarget.value; send({ stpin }); }}>
          <option value={-1}>none (guess from the voltage)</option>
          {#each gpios as g}<option value={g}>GPIO {g}</option>{/each}
        </select></label>
      <label class="pin"><span class="lbl">Status light pin <i>active high</i></span>
        <select value={sled} onchange={(e) => { sled = +e.currentTarget.value; send({ sled }); }}>
          <option value={-1}>none</option>
          {#each gpios as g}<option value={g} disabled={isInputOnly(chip, g)}>GPIO {g}</option>{/each}
        </select></label>
      {#if status.board}<p class="help">This is a ChromaBay controller board: battery on GPIO 10 (÷2), USB power on GPIO 12, status light on GPIO 41.</p>{/if}
      {#if status.note}<p class="hint warn">{status.note}</p>{/if}
    </details>

    <p class="note" class:err={noteErr} aria-live="polite">{note}&nbsp;</p>
  {/if}
</div>

<style>
  .power { display: flex; flex-direction: column; gap: 0.7rem; }
  h4 { margin: 0.3rem 0 0; font-size: 0.9rem; }
  .slider, .pin { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; }
  .row { display: flex; align-items: baseline; justify-content: space-between; gap: 0.5rem; }
  .row b { font-weight: 600; font-variant-numeric: tabular-nums; }
  .lbl { opacity: 0.9; }
  i { font-style: normal; opacity: 0.5; font-size: 0.72rem; margin-left: 0.25rem; }
  .switch { display: flex; align-items: center; gap: 0.6rem; font-size: 0.9rem; }
  .switch.small { font-size: 0.85rem; }
  .switch input { width: 1.2rem; height: 1.2rem; flex: none; }
  select, input[type=number] {
    padding: 0.5rem 0.55rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.06); color: inherit; font-size: 0.95rem;
  }
  input[type=number] { max-width: 8rem; }
  input[type=range] { width: 100%; height: 2rem; accent-color: #4f8cff; }
  .help { margin: 0; font-size: 0.75rem; opacity: 0.6; line-height: 1.35; }
  .battery { display: flex; align-items: center; gap: 0.8rem; padding: 0.6rem; border-radius: 10px; background: rgba(255,255,255,0.04); }
  .cell { position: relative; width: 5.5rem; height: 2.2rem; border: 2px solid rgba(255,255,255,0.6); border-radius: 6px; overflow: hidden; flex: none; }
  .cell::after { content: ''; position: absolute; right: -6px; top: 30%; width: 4px; height: 40%; background: rgba(255,255,255,0.6); }
  .fill { position: absolute; inset: 0 auto 0 0; transition: width 0.4s; opacity: 0.8; }
  .cell span { position: relative; display: block; text-align: center; line-height: 2rem; font-weight: 700; font-variant-numeric: tabular-nums; }
  .facts { font-size: 0.85rem; }
  .facts .small { font-size: 0.75rem; opacity: 0.65; }
  .events { display: flex; flex-direction: column; gap: 0.35rem; }
  .btn {
    align-self: flex-start; padding: 0.45rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.82rem; font-weight: 600; cursor: pointer;
  }
  .advanced { display: flex; flex-direction: column; gap: 0.6rem; }
  .advanced > summary { cursor: pointer; font-size: 0.85rem; opacity: 0.8; padding: 0.2rem 0; }
  .advanced[open] > *:not(summary) { margin-top: 0.6rem; }
  .hint { font-size: 0.82rem; opacity: 0.7; margin: 0; }
  .hint.warn { color: #fca5a5; opacity: 0.95; }
  .note { margin: 0; font-size: 0.78rem; color: #86efac; min-height: 1em; }
  .note.err { color: #fca5a5; }
</style>
