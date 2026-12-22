<script lang="ts">
  import { tick, onDestroy, untrack } from 'svelte';
  import { get, type Readable } from 'svelte/store';
  import { goto } from '$app/navigation';
  import { base } from '$app/paths';
  import { onboardingStep, closeOnboarding } from '$lib/stores/onboardingStore';
  import { connectedDevices } from '$lib/stores/deviceStore';
  import { currentPatternName, patterns, ensureTourDemoPattern } from '$lib/stores/patternsStore';
  import { flowNodes, nodeParameters, selectPattern } from '$lib/flowStore';
  import { modulators } from '$lib/stores/modulatorStore';
  import { exitCycle } from '$lib/stores/cycleStore';
  import { authUser } from '$lib/stores/authStore';

  // A guided task on a tab: point at the real control, let the user use it, and notice when
  // they have. `watch` calls `done` once the thing has happened and returns its cleanup.
  type Task = {
    prepare?: () => Promise<void>;
    target: () => Element | null;
    doneTarget?: () => Element | null; // what to ring once done, if not the control itself
    text: () => string; // re-read on every measure, so it can describe what the page shows now
    hint?: string; // shorter text for while something the task opened covers the control
    doneText: () => string;
    watch: (done: () => void) => () => void;
  };
  type Step = { target: string; route: string; title: string; body: (knobs: boolean) => string; task: Task };

  const q = (sel: string) => document.querySelector(sel);
  const isNative = () => typeof window !== 'undefined' && !!(window as any).Capacitor?.isNativePlatform?.();
  // Fires `done` the first time `test` passes for a later value of `store` (the value current
  // when watching starts is only the baseline).
  function after<T>(store: Readable<T>, test: (v: T, first: T) => boolean, done: () => void) {
    const first = get(store);
    return store.subscribe((v) => { if (test(v, first)) done(); });
  }
  // The knobs actually on the Interact page: it leaves out ones on nodes not wired to Output,
  // and adds ones for automation, so the stores alone don't say.
  const firstKnob = () => q('[data-tour-target="knob"]');
  const otherPatternItem = () => q('[data-tour-target="pattern-list"] .pattern-item:not(.current)');
  const galleryImport = () => q('[data-tour-target="gallery"] .import-btn');

  let demoLoaded = $state(false);
  let otherPattern = $state(false);

  const steps: Step[] = [
    {
      target: 'devices',
      route: '/devices',
      title: 'Connect your lights',
      body: () => 'Find ChromaBay controllers over Bluetooth or WiFi and set up their LEDs: strips, panels, or any shape, mapped with your camera. No controller yet? Install ChromaBay on an ESP32 over USB, or convert a WLED device, further down this page.',
      task: {
        target: () => q('[data-tour-target="connect"] .btn') ?? q('[data-tour-target="connect"]'),
        text: () => {
          // The page offers a button only where one helps: the picker (web), or whatever gets
          // Bluetooth going (app).
          const button = q('[data-tour-target="connect"] .btn')?.textContent?.trim();
          if (isNative()) {
            return (button ? `Tap ${button} so ChromaBay can find your controller.`
              : 'Nearby controllers show up below as they are found. Tap Connect on yours.') + ' No hardware yet? Skip this one.';
          }
          return button
            ? `Tap ${button} and choose your controller from the list. No hardware yet? Skip this one.`
            : 'This browser can’t use Bluetooth. To connect lights, open ChromaBay in Chrome or Edge, or use the iPhone app. You can skip this for now.';
        },
        doneText: () => 'Connected. Your lights play the current pattern and follow whatever you do next. If they stay dark, open Settings on the device’s card and check the LED type, count and pin.',
        watch: (done) => {
          if (get(connectedDevices).size > 0) { done(); return () => {}; }
          return after(connectedDevices, (m, first) => m.size > first.size, done);
        },
      },
    },
    {
      target: 'patterns',
      route: '/patterns',
      title: 'Pick a pattern',
      body: () => 'Your pattern library, with live previews. Tap one to play it on every connected device, publish your own with 🔗, or import from the online gallery. With a device connected, Cycle rotates through the patterns synced to it.',
      task: {
        prepare: async () => { otherPattern = get(patterns).length > 1; },
        target: () =>
          (otherPattern ? otherPatternItem() : null) ??
          galleryImport() ??
          q('[data-tour-target="gallery"]') ??
          q('[data-tour-target="pattern-list"]'),
        doneTarget: () => q('[data-tour-target="pattern-list"] .pattern-item.current'),
        text: () => otherPattern
          ? 'Tap another pattern to play it.'
          : galleryImport()
            ? 'Tap Import on a pattern from the online gallery to add it to your library and play it.'
            : 'Patterns to import show up here once the online gallery loads. If you’re offline, skip this one.',
        doneText: () => `Now playing “${get(currentPatternName)}”, here and on any connected lights.` +
          (q('[data-tour-target="gallery"]') ? ' Once lights are connected, press and hold a gallery pattern to preview it on them.' : ''),
        watch: (done) => after(currentPatternName, (n, first) => !!n && n !== first, done),
      },
    },
    {
      target: 'interact',
      route: '/interact',
      title: 'Play with it live',
      body: (knobs) => 'Big knobs and color wheels for the current pattern’s controls, made for tweaking in real time. The arrows at the top switch patterns.' +
        (knobs ? '' : ' This pattern has no knobs yet; Try it switches to a demo pattern that does.'),
      task: {
        prepare: async () => {
          demoLoaded = false;
          // The page may still be loading the pattern; give its knobs a moment to appear.
          for (let i = 0; i < 10 && !firstKnob(); i++) await new Promise((r) => setTimeout(r, 100));
          if (firstKnob()) return;
          await selectPattern(await ensureTourDemoPattern(), exitCycle);
          demoLoaded = true;
        },
        target: firstKnob,
        text: () => (demoLoaded ? 'This is the Tour Demo pattern, which has knobs. ' : '') + 'Turn this knob and watch the pattern change.',
        doneText: () => 'Connected lights follow every turn. Once you’ve connected some, the preview can show your LED layout too. You choose which controls appear here: tap 🖐️ next to any parameter in the editor.',
        watch: (done) => {
          // The page settles its knobs (writing their starting values) as it mounts, so take
          // the baseline once that has happened rather than counting it as a turn.
          // Knobs drive parameters or, for automated ones, the automation's own settings.
          const snap = () => JSON.stringify([get(nodeParameters), get(modulators)].map((s) => [...s].map(([id, m]) => [id, [...m]])));
          let unsubs: (() => void)[] = [];
          const t = setTimeout(() => {
            const first = snap();
            const check = () => { if (snap() !== first) done(); };
            unsubs = [nodeParameters.subscribe(check), modulators.subscribe(check)];
          }, 1000);
          return () => { clearTimeout(t); unsubs.forEach((u) => u()); };
        },
      },
    },
    {
      target: 'editor',
      route: '/editor',
      title: 'Build your own',
      body: () => 'Patterns are graphs of generators and effects. Add nodes, wire them together, and watch the preview update as you go. Special nodes react to sound or motion, or run code you write yourself.',
      task: {
        target: () => q('[data-tour-target="add-node"]'),
        text: () => 'Tap Add Node and pick a modifier, like Mirror or Blur.',
        hint: 'Scroll down to Modifiers and pick one, like Mirror or Blur.',
        doneText: () => 'Added. Drag from one node’s dot to another’s to wire it in. Tap a node to change its settings or delete it. To share a pattern, use Copy link under Actions.',
        watch: (done) => after(flowNodes, (ns, first) => ns.length > first.length, done),
      },
    },
    {
      target: 'settings',
      route: '/settings',
      title: 'Sync (optional)',
      body: () => 'Sign in to sync your patterns and devices between phone and web, and to publish to the gallery. Everything else works without an account. Under Help, further down, you can replay this tour or report a problem.',
      task: {
        target: () => q('[data-tour-target="signin"]'),
        text: () => q('[data-tour-target="signin"]')
          ? 'Enter an email and password to sign in, or tap Create account. It’s optional, so skip it if you like.'
          : 'Accounts aren’t available right now. Everything else works without one.',
        doneText: () => 'Signed in. Your library now syncs between your devices.',
        watch: (done) => {
          if (get(authUser)) { done(); return () => {}; }
          return after(authUser, (u) => !!u, done);
        },
      },
    },
  ];

  let step = $derived($onboardingStep);
  let knobsPresent = $state(true); // measured on the Interact page
  let tourIndex = $derived(typeof step === 'number' ? step : -1);
  let current = $derived(tourIndex >= 0 ? steps[tourIndex] : null);

  // 'intro' explains the tab; 'task' has the user actually use it.
  let mode = $state<'intro' | 'task'>('intro');
  let taskDone = $state(false);
  let preparing = $state(false);
  let stopWatch: () => void = () => {};

  // Geometry: the highlighted tab (intro) or the task's control (task), re-measured on a timer
  // because pages render, load and scroll underneath us.
  let tabRect = $state<DOMRect | null>(null);
  let taskRect = $state<DOMRect | null>(null);
  // The control is under something the task itself opened (the Add Node picker, a menu): get
  // out of its way instead of ringing an element nobody can see.
  let covered = $state(false);
  let taskText = $state('');
  let scrolledTo: Element | null = null; // the control last brought into view
  let vw = $state(0);
  let vh = $state(0);
  let navTop = $state(0);
  let primaryBtn = $state<HTMLButtonElement | null>(null);

  function measure() {
    vw = window.innerWidth;
    vh = window.innerHeight;
    navTop = q('.bottom-nav')?.getBoundingClientRect().top ?? vh;
    tabRect = current ? q(`[data-tour="${current.target}"]`)?.getBoundingClientRect() ?? null : null;
    knobsPresent = !!firstKnob() || !q('.no-knobs-message');
    const task = current && mode === 'task' ? current.task : null;
    if (task && !taskDone) taskText = task.text();
    const el = task ? (taskDone && task.doneTarget ? task.doneTarget() : task.target()) : null;
    // Bring each control into view once (it can appear late, as the gallery loads); after that
    // the ring just follows it.
    if (el && !taskDone && el !== scrolledTo) {
      scrolledTo = el;
      el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
    taskRect = el?.getBoundingClientRect() ?? null;
    covered = false;
    if (el && taskRect && taskRect.width > 0) {
      const cx = Math.min(vw - 1, Math.max(0, taskRect.left + taskRect.width / 2));
      const cy = Math.min(vh - 1, Math.max(0, taskRect.top + taskRect.height / 2));
      const top = document.elementFromPoint(cx, cy);
      covered = !!top && top !== el && !el.contains(top) && !top.closest('.ob-card');
    }
  }
  let timer: ReturnType<typeof setInterval> | null = null;
  $effect(() => {
    if (step === null) { if (timer) { clearInterval(timer); timer = null; } return; }
    if (!timer) timer = setInterval(measure, 250);
  });
  onDestroy(() => { if (timer) clearInterval(timer); stopWatch(); });

  function endTask() { stopWatch(); stopWatch = () => {}; mode = 'intro'; taskDone = false; scrolledTo = null; }

  $effect(() => {
    // New step: show its tab (navigating there), back in intro mode.
    void step;
    untrack(() => {
      endTask();
      if (step === null) return;
      const s = current;
      if (s && !location.pathname.startsWith(`${base}${s.route}`)) goto(`${base}${s.route}`);
      measure();
      tick().then(() => primaryBtn?.focus());
    });
  });

  async function tryIt() {
    if (!current) return;
    const s = current;
    preparing = true;
    try { await s.task.prepare?.(); } finally { preparing = false; }
    if (current !== s) return;
    mode = 'task';
    taskDone = false;
    stopWatch = s.task.watch(() => { taskDone = true; });
    measure();
  }

  const CARD_W = 340;
  const GUTTER = 16;
  let cardW = $derived(Math.min(CARD_W, vw - GUTTER * 2));
  // Intro: centred over the tab with an arrow pointing at it.
  let cardLeft = $derived(
    tabRect ? Math.max(GUTTER, Math.min(vw - GUTTER - cardW, tabRect.left + tabRect.width / 2 - cardW / 2)) : GUTTER
  );
  let arrowLeft = $derived(tabRect ? tabRect.left + tabRect.width / 2 - cardLeft : cardW / 2);
  let cardBottom = $derived(tabRect ? vh - tabRect.top + 14 : 96);
  const pad = (r: DOMRect, p: number) => ({
    left: Math.max(2, r.left - p),
    top: Math.max(2, r.top - p),
    right: Math.min(vw - 2, r.right + p),
    bottom: Math.min(vh - 2, r.bottom + p),
  });
  let spot = $derived(mode === 'intro' && tabRect ? pad(tabRect, 4) : null);
  let ring = $derived(mode === 'task' && !covered && taskRect && taskRect.height > 0 ? pad(taskRect, 6) : null);
  // Task: centred above or below the control, whichever side has more room, never over the tabs.
  // Where that would cover the control (a phone on its side), go beside it instead; if it can't
  // be cleared at all, cover as little of it as possible.
  let cardH = $state(0);
  let taskPos = $derived.by(() => {
    const h = cardH || 200;
    const floor = navTop || vh;
    const low = Math.max(GUTTER, floor - 12 - h);
    const center = (vw - cardW) / 2;
    const atTop = !!taskRect && taskRect.top + taskRect.height / 2 > floor / 2;
    if (covered && !taskDone) return { left: center, top: 12 };
    const ys = atTop ? [12, low] : [low, 12];
    const spots = [center, vw - GUTTER - cardW, GUTTER].flatMap((left) => ys.map((top) => ({ left, top })));
    const r = ring;
    if (!r) return spots[0];
    const overlap = (p: { left: number; top: number }) =>
      Math.max(0, Math.min(p.left + cardW, r.right) - Math.max(p.left, r.left)) *
      Math.max(0, Math.min(p.top + h, r.bottom) - Math.max(p.top, r.top));
    return spots.reduce((best, p) => (overlap(p) < overlap(best) ? p : best));
  });

  function startTour() { onboardingStep.set(0); }
  function next() {
    if (tourIndex >= steps.length - 1) closeOnboarding();
    else onboardingStep.set(tourIndex + 1);
  }
  function back() {
    if (mode === 'task') { endTask(); measure(); return; }
    if (tourIndex > 0) onboardingStep.set(tourIndex - 1);
    else onboardingStep.set('welcome');
  }

  function onKey(e: KeyboardEvent) {
    if (step === null) return;
    const el = e.target as HTMLElement | null;
    if (el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName))) return;
    // During a task the keys belong to the page: arrows turn a focused knob, and Escape closes
    // whatever the task opened (the Add Node picker) before it closes the tour.
    if (mode === 'task' && (e.key !== 'Escape' || covered)) return;
    if (e.key === 'Escape') { e.preventDefault(); closeOnboarding(); }
    else if (tourIndex >= 0 && e.key === 'ArrowRight') next();
    else if (tourIndex >= 0 && e.key === 'ArrowLeft') back();
  }
</script>

<svelte:window onkeydown={onKey} onresize={() => step !== null && measure()} />

{#if step === 'welcome'}
  <!-- Clicking the dimmed backdrop dismisses the welcome, same as Skip. -->
  <div class="ob-backdrop" role="presentation" onclick={(e) => { if (e.target === e.currentTarget) closeOnboarding(); }}>
    <div class="ob-welcome" role="dialog" aria-modal="true" aria-labelledby="ob-welcome-title">
      <button class="ob-close" aria-label="Close" onclick={closeOnboarding}>×</button>
      <div class="ob-strip" aria-hidden="true">
        {#each Array(12) as _, i}<span style="--i:{i}"></span>{/each}
      </div>
      <h2 id="ob-welcome-title">Welcome to ChromaBay</h2>
      <p>Design LED patterns on your phone or in the browser, then play them on ESP32-powered lights over Bluetooth or WiFi.</p>
      <p class="ob-muted">No hardware yet? You can still browse, preview and build patterns. Everything here runs without a device or an account.</p>
      <div class="ob-actions">
        <button class="ob-btn ghost" onclick={closeOnboarding}>Skip</button>
        <button class="ob-btn primary" bind:this={primaryBtn} onclick={startTour}>Show me around</button>
      </div>
    </div>
  </div>
{:else if current && mode === 'intro'}
  <!-- Blocks taps on the page while explaining; Try it hands the page back. -->
  <div class="ob-blocker" role="presentation"></div>
  {#if spot}
    <div
      class="ob-spotlight"
      aria-hidden="true"
      style="left:{spot.left}px; top:{spot.top}px; width:{spot.right - spot.left}px; height:{spot.bottom - spot.top}px"
    ></div>
  {/if}
  <div
    class="ob-card"
    role="dialog"
    aria-modal="true"
    aria-labelledby="ob-step-title"
    aria-describedby="ob-step-body"
    style="left:{cardLeft}px; bottom:{cardBottom}px; width:{cardW}px; --arrow-left:{arrowLeft}px"
  >
    <button class="ob-close" aria-label="Close tour" onclick={closeOnboarding}>×</button>
    <p class="ob-count">{tourIndex + 1} of {steps.length}</p>
    <h2 id="ob-step-title">{current.title}</h2>
    <p id="ob-step-body">{current.body(knobsPresent)}</p>
    <div class="ob-actions">
      <button class="ob-btn link" onclick={closeOnboarding}>Skip tour</button>
      <span class="ob-spacer"></span>
      <button class="ob-btn ghost" onclick={back}>Back</button>
      <button class="ob-btn ghost" onclick={tryIt} disabled={preparing}>{preparing ? '…' : 'Try it'}</button>
      <button class="ob-btn primary" bind:this={primaryBtn} onclick={next}>
        {tourIndex === steps.length - 1 ? 'Done' : 'Next'}
      </button>
    </div>
  </div>
{:else if current}
  <!-- Task: the page is live; a ring marks the control and the card says what to do. -->
  {#if ring}
    <div
      class="ob-ring"
      class:done={taskDone}
      aria-hidden="true"
      style="left:{ring.left}px; top:{ring.top}px; width:{ring.right - ring.left}px; height:{ring.bottom - ring.top}px"
    ></div>
  {/if}
  <div
    class="ob-card task"
    class:done={taskDone}
    class:compact={covered && !taskDone}
    role="dialog"
    aria-labelledby="ob-step-title"
    aria-live="polite"
    bind:offsetHeight={cardH}
    style="left:{taskPos.left}px; width:{cardW}px; top:max({taskPos.top}px, env(safe-area-inset-top, 0px))"
  >
    <button class="ob-close" aria-label="Close tour" onclick={closeOnboarding}>×</button>
    <p class="ob-count">{tourIndex + 1} of {steps.length} · Try it</p>
    <h2 id="ob-step-title">{taskDone ? 'Nice!' : current.title}</h2>
    <p>{taskDone ? current.task.doneText() : covered ? (current.task.hint ?? taskText) : taskText}</p>
    <div class="ob-actions">
      <button class="ob-btn link" onclick={back}>Back</button>
      <span class="ob-spacer"></span>
      {#if taskDone}
        <button class="ob-btn primary" onclick={next}>{tourIndex === steps.length - 1 ? 'Done' : 'Next'}</button>
      {:else}
        <button class="ob-btn ghost" onclick={next}>{tourIndex === steps.length - 1 ? 'Finish' : 'Skip'}</button>
      {/if}
    </div>
  </div>
{/if}

<style>
  .ob-backdrop {
    position: fixed;
    inset: 0;
    z-index: 5000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 16px;
    background: rgba(0, 0, 0, 0.6);
    backdrop-filter: blur(4px);
    animation: ob-fade 0.2s ease-out;
  }
  .ob-blocker { position: fixed; inset: 0; z-index: 5000; }

  .ob-welcome,
  .ob-card {
    position: relative;
    box-sizing: border-box;
    color: #fff;
    background: linear-gradient(160deg, #2a2350 0%, #1a1633 100%);
    border: 1px solid rgba(255, 255, 255, 0.14);
    border-radius: 16px;
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.5);
    font-size: 0.95rem;
    line-height: 1.45;
  }
  .ob-welcome {
    width: 100%;
    max-width: 400px;
    padding: 1.5rem 1.4rem 1.2rem;
    animation: ob-rise 0.25s ease-out;
  }
  .ob-card {
    position: fixed;
    z-index: 5002;
    padding: 1rem 1.1rem 0.9rem;
    animation: ob-fade 0.15s ease-out;
  }
  /* Arrow pointing down at the highlighted tab (intro only). */
  .ob-card:not(.task)::after {
    content: '';
    position: absolute;
    bottom: -7px;
    left: calc(var(--arrow-left) - 7px);
    width: 14px;
    height: 14px;
    background: #1a1633;
    border-right: 1px solid rgba(255, 255, 255, 0.14);
    border-bottom: 1px solid rgba(255, 255, 255, 0.14);
    transform: rotate(45deg);
  }
  .ob-card.task { font-size: 0.9rem; }
  .ob-card.task h2 { font-size: 1.05rem; }
  .ob-card.task.done { border-color: rgba(134, 239, 172, 0.6); }
  /* Something the task opened is on top: shrink to a hint that lets taps through. */
  .ob-card.task.compact { padding: 0.55rem 0.9rem; pointer-events: none; opacity: 0.92; }
  .ob-card.task.compact :is(.ob-count, h2, .ob-actions, .ob-close) { display: none; }
  .ob-card.task.compact p { margin: 0; }

  /* Typing (the sign-in form): the keyboard leaves no room for the card, so step aside. */
  :global(html.keyboard-open) .ob-card.task { visibility: hidden; }
  /* Little height: a tighter card, so the control beside it stays in view. */
  @media (max-height: 600px) {
    .ob-card { padding: 0.7rem 0.9rem 0.6rem; font-size: 0.85rem; line-height: 1.35; }
    .ob-card.task { font-size: 0.85rem; }
    .ob-card p { margin-bottom: 0.4rem; }
    .ob-card h2 { font-size: 1.05rem; margin-bottom: 0.25rem; }
    .ob-card .ob-actions { margin-top: 0.5rem; }
    .ob-card .ob-btn { padding-top: 0.45rem; padding-bottom: 0.45rem; }
  }

  .ob-spotlight {
    position: fixed;
    z-index: 5001;
    border-radius: 14px;
    border: 2px solid #a5b4fc;
    /* The spread shadow dims the page around the tab, lightly enough to see the page. */
    box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.45), 0 0 18px rgba(165, 180, 252, 0.6);
    pointer-events: none;
    transition: left 0.25s ease, top 0.25s ease, width 0.25s ease, height 0.25s ease;
  }
  /* Task ring: no dimming (menus the task opens must stay readable), just a pulse. */
  .ob-ring {
    position: fixed;
    z-index: 5001;
    border-radius: 14px;
    border: 3px solid #a5b4fc;
    pointer-events: none;
    animation: ob-pulse 1.4s ease-in-out infinite;
    transition: left 0.2s ease, top 0.2s ease, width 0.2s ease, height 0.2s ease;
  }
  .ob-ring.done { border-color: #86efac; animation: none; }

  h2 { margin: 0 0 0.5rem; font-size: 1.2rem; }
  .ob-welcome h2 { font-size: 1.4rem; }
  p { margin: 0 0 0.75rem; }
  .ob-muted { color: rgba(255, 255, 255, 0.72); font-size: 0.88rem; }
  .ob-count {
    margin: 0 0 0.25rem;
    font-size: 0.75rem;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: #a5b4fc;
  }

  .ob-close {
    position: absolute;
    top: 6px;
    right: 8px;
    width: 36px;
    height: 36px;
    border: none;
    background: none;
    color: rgba(255, 255, 255, 0.6);
    font-size: 1.5rem;
    line-height: 1;
    cursor: pointer;
    border-radius: 8px;
  }
  .ob-close:hover { color: #fff; background: rgba(255, 255, 255, 0.08); }

  .ob-actions { display: flex; align-items: center; gap: 0.5rem; margin-top: 1rem; }
  .ob-welcome .ob-actions { justify-content: flex-end; }
  .ob-spacer { flex: 1; }
  .ob-btn {
    padding: 0.6rem 0.85rem;
    border-radius: 8px;
    font-size: 0.9rem;
    font-weight: 600;
    cursor: pointer;
    color: #fff;
    border: 1px solid transparent;
    white-space: nowrap;
  }
  .ob-btn:disabled { opacity: 0.6; cursor: default; }
  .ob-btn.primary { background: linear-gradient(135deg, #667eea, #764ba2); }
  .ob-btn.ghost { background: rgba(255, 255, 255, 0.08); border-color: rgba(255, 255, 255, 0.2); }
  .ob-btn.link {
    padding: 0.6rem 0;
    background: none;
    color: rgba(255, 255, 255, 0.65);
    font-weight: 500;
    text-decoration: underline;
  }
  .ob-btn:focus-visible, .ob-close:focus-visible { outline: 2px solid #a5b4fc; outline-offset: 2px; }

  /* A little strip of "LEDs" chasing a rainbow across the top of the welcome card. */
  .ob-strip { display: flex; gap: 6px; margin: 0 0 1rem; }
  .ob-strip span {
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: hsl(calc(var(--i) * 30), 90%, 60%);
    box-shadow: 0 0 10px hsl(calc(var(--i) * 30), 90%, 60%);
    animation: ob-chase 2.4s linear infinite;
    animation-delay: calc(var(--i) * -0.2s);
  }

  @keyframes ob-chase { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
  @keyframes ob-fade { from { opacity: 0; } to { opacity: 1; } }
  @keyframes ob-rise { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
  @keyframes ob-pulse {
    0%, 100% { box-shadow: 0 0 0 0 rgba(165, 180, 252, 0.6); }
    50% { box-shadow: 0 0 0 8px rgba(165, 180, 252, 0); }
  }

  @media (prefers-reduced-motion: reduce) {
    .ob-strip span, .ob-backdrop, .ob-welcome, .ob-card, .ob-ring { animation: none; }
    .ob-spotlight, .ob-ring { transition: none; }
  }
</style>
