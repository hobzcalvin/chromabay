<script lang="ts">
  import { saveStart, saveDone, saveFail, type SaveToken } from '$lib/saveIndicator';
  // The device's motion sensor (accelerometer + gyro). Like AudioSettings: everything applies as
  // you change it, the device saves once you stop, and a live view polls the device so you can
  // check "which way is up" by tipping it.
  import {
    readMotionStatus, writeMotionSettings, MOTION_AXES,
    type MotionStatus, type MotionSettingsPatch,
  } from '$lib/ble';
  import { gpioChoices } from '$lib/gpio';
  import { addGalleryMotionExamples } from '$lib/examplePatterns';

  // Copies the motion example patterns from the online gallery into the library (never makes new ones).
  let examplesMsg = $state('');
  let addingExamples = $state(false);
  async function addMotionExamples() {
    addingExamples = true;
    examplesMsg = 'Looking in the gallery…';
    const r = await addGalleryMotionExamples();
    addingExamples = false;
    examplesMsg = !r.ok ? r.error
      : r.added.length ? `Added from the gallery: ${r.added.join(', ')}.`
      : r.found ? 'They’re already in your patterns.'
      : 'The examples aren’t in the gallery yet.';
  }

  let { deviceId, chip }: { deviceId: string; chip?: string } = $props();

  let status = $state<MotionStatus | null>(null);
  let loaded = $state(false);
  let note = $state('');
  let noteErr = $state(false);

  let en = $state(false), sim = $state(false);
  let sda = $state(-1), scl = $state(-1);
  let ri = $state(0), up = $state(2);
  let tap = $state(50), tapbtn = $state(false);

  const gpios = $derived(gpioChoices(chip));

  function apply(s: MotionStatus) {
    en = s.en === 1; sim = s.sim === 1;
    sda = s.sda; scl = s.scl;
    ri = s.ri; up = s.up;
    tap = s.tap; tapbtn = s.tapbtn === 1;
  }

  $effect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      if (stop) return;
      const s = await readMotionStatus(deviceId).catch(() => null);
      if (s && !stop) status = s;
      timer = setTimeout(poll, 150);
    };
    readMotionStatus(deviceId).then((s) => {
      if (stop) return;
      status = s;
      if (s) apply(s);
      loaded = true;
      timer = setTimeout(poll, 150);
    });
    return () => { stop = true; clearTimeout(timer); };
  });

  // Coalesced writes, at most one in flight (as in AudioSettings).
  let pending: MotionSettingsPatch = {};
  let sending = false;
  let lastSent = 0;
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  let saveTok: SaveToken = 0;
  function send(patch: MotionSettingsPatch) { saveTok = saveStart(); pending = { ...pending, ...patch }; void pump(); }
  async function pump() {
    if (sending || Object.keys(pending).length === 0) return;
    sending = true;
    const wait = 120 - (Date.now() - lastSent);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    const p = pending;
    pending = {};
    try {
      await writeMotionSettings(deviceId, p);
      if (!Object.keys(pending).length) saveDone(saveTok);
    } catch (e: any) {
      saveFail(saveTok, 'Couldn’t reach the device: ' + (e?.message ?? e));
    }
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { if (!noteErr) note = ''; }, 1500);
    lastSent = Date.now();
    sending = false;
    void pump();
  }

  // ---- which way is up ----
  const axisOf = (code: number) => Math.floor(code / 2);
  const neg = (code: number) => code ^ 1;
  function setMount(r: number, u: number) {
    if (axisOf(r) === axisOf(u)) return;
    ri = r; up = u;
    send({ ri, up });
  }
  // Up = the sensor axis the accelerometer reads +1 g along right now (it reads "up" at rest).
  function upFromNow() {
    if (!status) return;
    const a = status.raw;
    let k = 0;
    for (let i = 1; i < 3; i++) if (Math.abs(a[i]) > Math.abs(a[k])) k = i;
    const u = 2 * k + (a[k] < 0 ? 1 : 0);
    let r = ri;
    if (axisOf(r) === axisOf(u)) r = [0, 2, 4].find((c) => axisOf(c) !== axisOf(u))!;
    setMount(r, u);
  }
  // Turn the picture a quarter turn: right becomes down, up becomes right.
  function rotate() { setMount(neg(up), ri); }
  // Face the other way (the sensor seen from behind): left and right swap.
  function flip() { setMount(neg(ri), up); }
  const upChoices = $derived([0, 1, 2, 3, 4, 5].filter((c) => axisOf(c) !== axisOf(ri)));
  const rightChoices = $derived([0, 1, 2, 3, 4, 5].filter((c) => axisOf(c) !== axisOf(up)));

  // ---- live view ----
  const clamp = (v: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
  // Where a ball would roll on the display: gravity's x/y in the pattern frame, at the edge when
  // the display stands upright, in the middle when it lies flat.
  const ballX = $derived(50 + 40 * clamp(status?.dx ?? 0));
  const ballY = $derived(50 + 40 * clamp(status?.dy ?? 0));
  const turnDeg = $derived(Math.round((((status?.ang ?? 0) + 0.5) % 1 - 0.5) * 360));
  const facing = $derived.by(() => {
    if (!status) return '';
    if (status.dz < -0.75) return 'lying face up';
    if (status.dz > 0.75) return 'lying face down';
    if (status.dy > 0.75) return 'upright';
    if (status.dy < -0.75) return 'upside down';
    if (status.dx > 0.75) return 'on its right edge';  // gravity toward +x: the right edge is down
    if (status.dx < -0.75) return 'on its left edge';
    return 'tilted';
  });
  const pct = (v: number | undefined) => `${Math.round(clamp(v ?? 0, 0, 1) * 100)}%`;
  let lastTaps = 0, tapFlash = $state(false);
  $effect(() => {
    const t = (status?.taps ?? 0) + (status?.dtaps ?? 0);
    if (t !== lastTaps) { if (lastTaps) { tapFlash = true; setTimeout(() => (tapFlash = false), 250); } lastTaps = t; }
  });
</script>

<div class="motion">
  {#if !loaded}
    <p class="hint">Reading motion settings…</p>
  {:else if !status}
    <p class="hint">This device's firmware doesn't support a motion sensor.</p>
  {:else}
    <label class="switch">
      <input type="checkbox" checked={en} onchange={(e) => { en = e.currentTarget.checked; send({ en: en ? 1 : 0 }); }} />
      <span>Use a motion sensor</span>
    </label>

    {#if en}
      <div class="field">
        <span class="lbl">Sensor</span>
        <div class="seg" role="group" aria-label="Sensor">
          <button type="button" class:on={!sim} aria-pressed={!sim} onclick={() => { sim = false; send({ sim: 0 }); }}>Motion sensor (I2C)</button>
          <button type="button" class:on={sim} aria-pressed={sim} onclick={() => { sim = true; send({ sim: 1 }); }}>Simulated</button>
        </div>
        {#if sim}<p class="help">No sensor: the same gently rocking display the app's preview shows, with a tap every 4 s and a shake every 12 s.</p>{/if}
      </div>

      {#if !sim}
        <div class="pins">
          <label class="pin"><span class="lbl">Data <i>SDA</i></span>
            <select value={sda} onchange={(e) => { sda = +e.currentTarget.value; send({ sda }); }}>
              <option value={-1}>—</option>
              {#each gpios as g}<option value={g}>GPIO {g}</option>{/each}
            </select></label>
          <label class="pin"><span class="lbl">Clock <i>SCL</i></span>
            <select value={scl} onchange={(e) => { scl = +e.currentTarget.value; send({ scl }); }}>
              <option value={-1}>—</option>
              {#each gpios as g}<option value={g}>GPIO {g}</option>{/each}
            </select></label>
        </div>
        <p class="help">An ST LSM6DS3-family sensor (LSM6DS3, LSM6DS3TR-C, LSM6DSL, LSM6DSO, ISM330) at I2C address 0x6A or 0x6B.{status.board ? ' The ChromaBay controller board has one built in on GPIO 8 / 9.' : ''}</p>
      {/if}

      <!-- Live view -->
      <div class="live">
        <p class="status" class:warn={status.run === 0}>{status.status}{status.run && !sim ? ` · ${status.temp.toFixed(0)}°C` : ''}</p>
        {#if status.run}
          <div class="view">
            <div class="display" aria-label="The display, as you look at it">
              <span class="edge top">top</span>
              <div class="ball" style:left={`${ballX}%`} style:top={`${ballY}%`}></div>
              <div class="tap" class:on={tapFlash}></div>
            </div>
            <div class="readout">
              <div><b>{facing}</b></div>
              <div>Turned {turnDeg}°</div>
              <div class="meter"><span>Shake</span><div class="bar"><div style:width={pct(status.mot)}></div></div></div>
              <div class="meter"><span>Spin</span><div class="bar"><div style:width={pct(status.spin)}></div></div></div>
              <div class="small">Taps {status.taps} · double {status.dtaps} · shakes {status.shakes}</div>
            </div>
          </div>
          <p class="help">The square is the display as you face it. Tip the real display: the ball should roll the same way (downhill). If it doesn't, fix "which way is up" below.</p>
        {/if}
      </div>

      <div class="field">
        <div class="row"><span class="lbl">Which way is up</span></div>
        <div class="mount">
          <label class="pin"><span class="lbl">Up is the sensor's</span>
            <select value={up} onchange={(e) => setMount(ri, +e.currentTarget.value)}>
              {#each upChoices as c}<option value={c}>{MOTION_AXES[c]}</option>{/each}
            </select></label>
          <label class="pin"><span class="lbl">Right is the sensor's</span>
            <select value={ri} onchange={(e) => setMount(+e.currentTarget.value, up)}>
              {#each rightChoices as c}<option value={c}>{MOTION_AXES[c]}</option>{/each}
            </select></label>
        </div>
        <div class="buttons">
          {#if !sim}<button type="button" class="btn small" disabled={!status.run} onclick={upFromNow}>Up = how it hangs now</button>{/if}
          <button type="button" class="btn small" onclick={rotate}>Rotate 90°</button>
          <button type="button" class="btn small" onclick={flip}>Mirror left/right</button>
        </div>
        <p class="help">Hang or stand the display the way it will be used, then press <b>Up = how it hangs now</b>. Then tip it to the right: if the ball goes left, press <b>Mirror</b>; if it goes up or down, press <b>Rotate</b> until it goes right. For a display lying flat (a table), choose up as the direction the top edge points.</p>
      </div>

      <div class="slider">
        <div class="row"><span class="lbl">Tap sensitivity</span><b>{tap}</b></div>
        <input type="range" min="0" max="100" step="1" value={tap}
          oninput={(e) => { tap = +e.currentTarget.value; send({ tap }); }} />
        <p class="help">Higher counts lighter taps. Too high and bumps count too.</p>
      </div>
      <label class="switch">
        <input type="checkbox" checked={tapbtn} onchange={(e) => { tapbtn = e.currentTarget.checked; send({ tapbtn: tapbtn ? 1 : 0 }); }} />
        <span>Tapping the device works like its first button <i>tap = click, double tap = double click</i></span>
      </label>
    {:else}
      <p class="hint">With a motion sensor, patterns can react to how the display is tipped, turned, shaken and tapped: the 📳 Motion choices under a parameter's 🔄, and the Motion, Sand and Fluid nodes. Choose “Simulated” to try them without one.</p>
    {/if}

    <div class="field">
      <button type="button" class="btn small" disabled={addingExamples} onclick={addMotionExamples}>Add motion example patterns</button>
      <p class="help" aria-live="polite">{examplesMsg || 'Sand, water, a level horizon, a rolling marble and more, copied from the gallery into your patterns (📳 marks patterns that react to motion).'}</p>
    </div>

    <p class="note" class:err={noteErr} aria-live="polite">{note}&nbsp;</p>
  {/if}
</div>

<style>
  .motion { display: flex; flex-direction: column; gap: 0.7rem; }
  .field, .slider, .pin { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.85rem; }
  .row { display: flex; align-items: baseline; justify-content: space-between; gap: 0.5rem; }
  .row b { font-weight: 600; font-variant-numeric: tabular-nums; }
  .lbl { opacity: 0.9; }
  i { font-style: normal; opacity: 0.5; font-size: 0.72rem; margin-left: 0.25rem; }
  .switch { display: flex; align-items: center; gap: 0.6rem; font-size: 0.9rem; }
  .switch input { width: 1.2rem; height: 1.2rem; flex: none; }
  select {
    padding: 0.5rem 0.55rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.06); color: inherit; font-size: 0.95rem;
  }
  .pins, .mount { display: grid; grid-template-columns: repeat(auto-fill, minmax(8.5rem, 1fr)); gap: 0.5rem; }
  input[type=range] { width: 100%; height: 2rem; accent-color: #4f8cff; }
  .help { margin: 0; font-size: 0.75rem; opacity: 0.6; line-height: 1.35; }
  .seg { display: flex; }
  .seg button {
    flex: 1; padding: 0.55rem 0.3rem; border: 1px solid rgba(255,255,255,0.25); border-left-width: 0;
    background: rgba(255,255,255,0.06); color: #fff; font-size: 0.82rem; font-weight: 600; cursor: pointer;
  }
  .seg button:first-child { border-left-width: 1px; border-radius: 8px 0 0 8px; }
  .seg button:last-child { border-radius: 0 8px 8px 0; }
  .seg button.on { background: #4f8cff; border-color: #4f8cff; }
  .live { display: flex; flex-direction: column; gap: 0.45rem; padding: 0.6rem; border-radius: 10px; background: rgba(255,255,255,0.04); }
  .status { margin: 0; font-size: 0.82rem; opacity: 0.9; }
  .status.warn { color: #fca5a5; }
  .view { display: flex; gap: 0.8rem; align-items: center; }
  .display { position: relative; width: 7.5rem; height: 7.5rem; flex: none; border-radius: 6px;
    background: repeating-linear-gradient(0deg, rgba(255,255,255,0.05) 0 1px, transparent 1px 12.5%),
                repeating-linear-gradient(90deg, rgba(255,255,255,0.05) 0 1px, transparent 1px 12.5%), #0b1220;
    border: 1px solid rgba(255,255,255,0.2); }
  .edge.top { position: absolute; top: 2px; left: 50%; transform: translateX(-50%); font-size: 0.6rem; opacity: 0.45; pointer-events: none; }
  .ball { position: absolute; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%;
    background: radial-gradient(circle at 35% 35%, #fff, #4f8cff); transition: left 0.15s linear, top 0.15s linear; }
  .tap { position: absolute; inset: 0; border-radius: 6px; box-shadow: inset 0 0 0 0 #f472b6; transition: box-shadow 0.2s; }
  .tap.on { box-shadow: inset 0 0 0 4px #f472b6; transition: none; }
  .readout { display: flex; flex-direction: column; gap: 0.3rem; font-size: 0.78rem; flex: 1; min-width: 0; }
  .readout .small { opacity: 0.6; font-size: 0.72rem; }
  .meter { display: grid; grid-template-columns: 2.8rem 1fr; align-items: center; gap: 0.4rem; }
  .bar { height: 8px; border-radius: 4px; background: rgba(255,255,255,0.08); overflow: hidden; }
  .bar > div { height: 100%; background: #4f8cff; transition: width 0.15s linear; }
  .buttons { display: flex; flex-wrap: wrap; gap: 0.4rem; }
  .btn {
    padding: 0.45rem 0.9rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15);
    background: rgba(255,255,255,0.08); color: #fff; font-size: 0.82rem; font-weight: 600; cursor: pointer;
  }
  .btn:disabled { opacity: 0.55; cursor: default; }
  .hint { font-size: 0.82rem; opacity: 0.7; margin: 0; }
  .note { margin: 0; font-size: 0.78rem; color: #86efac; min-height: 1em; }
  .note.err { color: #fca5a5; }
</style>
