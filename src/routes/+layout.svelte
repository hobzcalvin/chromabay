<script lang="ts">
  import { page } from '$app/stores';
  import { base } from '$app/paths';
  import { onMount } from 'svelte';
  import { get } from 'svelte/store';
  import { connectedDevices } from '$lib/stores/deviceStore';
  import { cycleActive } from '$lib/stores/cycleStore';
  import { loadPatterns, currentPattern } from '$lib/stores/patternsStore';
  import { loadSerializedPattern, initializeDefaultPattern } from '$lib/flowStore';
  import { SvelteFlowProvider } from '@xyflow/svelte';
  import '$lib/ownerKey'; // keeps the key for secured devices in step with the account
  import '$lib/patternSync'; // activates cloud library sync (inert unless signed in)
  import { BUILD_CHANNEL, BUILD_CHANNEL_TITLE, buildChannelEnded, fetchChannels, switchAppChannel } from '$lib/channel';
  import { initDeepLinks } from '$lib/deepLinks';
  import { prefetchLatestFirmwareSet } from '$lib/ble';
  import PreviewRenderHost from '$lib/components/PreviewRenderHost.svelte';
  import Onboarding from '$lib/components/Onboarding.svelte';
  import { maybeStartOnboarding } from '$lib/stores/onboardingStore';

  $: connected = $connectedDevices.size;

  // Load the current pattern into the flow store app-wide on startup. Connecting to a
  // device syncs whatever's in the flow store (serializeCurrentPattern), and the
  // Devices page never populated it — so connecting there used to push an empty
  // pattern until you visited Editor/Patterns. Loading here makes the current pattern
  // available no matter which page you land on.
  async function loadCurrentPatternIntoFlow() {
    try {
      await loadPatterns();
      const current = get(currentPattern);
      if (current) await loadSerializedPattern(current);
      else initializeDefaultPattern();
    } catch (e) {
      console.error('Layout: failed to load current pattern into flow store', e);
    }
  }

  // Retired experimental channels (their branch was deleted; see $lib/channel.ts).
  let channelEnded = false;
  let channelSwitchError = '';
  async function backToMain() {
    channelSwitchError = await switchAppChannel('');
  }
  async function checkChannel() {
    if (BUILD_CHANNEL) {
      // This build's channel is gone: nothing will update it, so go back to main at launch.
      // If that fails (offline), the banner says so and offers the way back.
      if (await buildChannelEnded()) { channelEnded = true; await backToMain(); }
      return;
    }
    // Main's app shell is what GitHub Pages serves for any missing path, including a retired
    // channel's /x/<id>/… pages (a bookmark or an open tab reloaded): go to the same page on
    // main, or to the channel's own start page if it's still live.
    const m = /^\/x\/([a-z0-9-]+)(\/.*)?$/.exec(location.pathname);
    if (!m) return;
    const list = await fetchChannels();
    location.replace(list?.some((c) => c.id === m[1]) ? `/x/${m[1]}/` : (m[2] || '/') + location.search);
  }

  // On-screen keyboard: iOS doesn't resize the page for the keyboard, it pans the whole
  // layout viewport up so the caret stays visible — which dragged the bottom nav up above
  // the keyboard (and pushed the top of the page under the status bar). While a text field
  // is focused and the visual viewport has shrunk, pin the app to the visible area above the
  // keyboard and hide the nav: it stays at the bottom, behind the keyboard, never shown.
  function isEditable(el: Element | null): boolean {
    if (!el) return false;
    if (el instanceof HTMLTextAreaElement) return true;
    if (el instanceof HTMLInputElement) return !['button', 'checkbox', 'radio', 'range', 'color', 'file', 'submit', 'reset', 'image'].includes(el.type);
    return (el as HTMLElement).isContentEditable === true;
  }
  function watchKeyboard(): () => void {
    const vv = window.visualViewport;
    if (!vv) return () => {};
    const root = document.documentElement;
    let fullHeight = vv.height;
    let raf = 0;
    function update() {
      raf = 0;
      const editing = isEditable(document.activeElement);
      // The un-keyboarded height: whatever the viewport is while nothing is being typed into
      // (so plain window resizes / rotations on desktop just move the baseline).
      if (!editing || vv!.height > fullHeight) fullHeight = vv!.height;
      const open = editing && vv!.scale <= 1.01 && vv!.height < fullHeight - 120;
      root.classList.toggle('keyboard-open', open);
      if (open) {
        root.style.setProperty('--kb-top', `${vv!.offsetTop}px`);
        root.style.setProperty('--kb-height', `${vv!.height}px`);
        // Undo any page pan iOS applied; the content area scrolls the caret into view itself.
        if (window.scrollY !== 0 || window.scrollX !== 0) window.scrollTo(0, 0);
      }
    }
    const schedule = () => { if (!raf) raf = requestAnimationFrame(update); };
    vv.addEventListener('resize', schedule);
    vv.addEventListener('scroll', schedule);
    document.addEventListener('focusin', schedule);
    document.addEventListener('focusout', schedule);
    update();
    return () => {
      if (raf) cancelAnimationFrame(raf);
      vv.removeEventListener('resize', schedule);
      vv.removeEventListener('scroll', schedule);
      document.removeEventListener('focusin', schedule);
      document.removeEventListener('focusout', schedule);
      root.classList.remove('keyboard-open');
    };
  }

  onMount(() => {
    checkChannel();
    loadCurrentPatternIntoFlow();
    initDeepLinks(); // auth emails open the app via universal links (native only)
    maybeStartOnboarding(); // first visit only: welcome card + optional tour of the tabs
    // Start immediately and independently of the Devices page / BLE connection. This caches
    // signed WiFi + no-WiFi images for every supported chip while internet is available,
    // so opening the app once is sufficient preparation for fully offline OTA later.
    prefetchLatestFirmwareSet().catch((e) => console.warn('[OTA] startup prefetch failed:', e));

    // Cmd/Ctrl+Shift+B anywhere: "something weird just happened" (feedback.ts attaches the
    // device diagnostics and the session replay).
    function onReportKey(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        import('$lib/feedback').then((m) => m.openProblemReport());
      }
    }
    window.addEventListener('keydown', onReportKey);

    // iOS Safari viewport height fix
    function setVHProperty() {
      let vh = window.innerHeight * 0.01;
      document.documentElement.style.setProperty('--vh', `${vh}px`);
    }
    
    // Set initial value
    setVHProperty();
    
    // Update on resize and orientation change
    window.addEventListener('resize', setVHProperty);
    window.addEventListener('orientationchange', () => {
      // Delay to account for browser UI changes
      setTimeout(setVHProperty, 100);
    });
    
    const stopKeyboardWatch = watchKeyboard();

    return () => {
      stopKeyboardWatch();
      window.removeEventListener('keydown', onReportKey);
      window.removeEventListener('resize', setVHProperty);
      window.removeEventListener('orientationchange', setVHProperty);
    };
  });
</script>

<SvelteFlowProvider>
  <!-- Renders each unique pattern preview once; PatternPreview instances blit the frames. -->
  <PreviewRenderHost />
  <div class="app-container">
    <div class="content-area">
      {#if BUILD_CHANNEL}
        <!-- An experimental build (see $lib/channel.ts): say so, and the way back is in Settings. -->
        {#if channelEnded}
          <button class="channel-banner" onclick={backToMain}>🧪 The experimental build “{BUILD_CHANNEL_TITLE}” has ended · {channelSwitchError ? 'couldn’t switch, tap to retry' : 'back to main'}</button>
        {:else}
          <a class="channel-banner" href="{base}/settings">🧪 Experimental: {BUILD_CHANNEL_TITLE} · switch builds in Settings</a>
        {/if}
      {/if}
      <slot />
    </div>
    
    <nav class="bottom-nav">
      <a data-tour="devices" href="{base}/devices" class:active={$page.url.pathname.startsWith(`${base}/devices`)}>
        <span class="emoji-wrap">
          <span class="emoji">💡</span>
          <span
            class="badge"
            class:green={connected>0}
            class:red={connected===0}
            data-single-digit={connected >= 0 && connected <= 9 ? 'true' : 'false'}
          >{connected}</span>
        </span>
        <span class="label">Devices</span>
      </a>
      <a data-tour="patterns" href="{base}/patterns" class:active={$page.url.pathname.startsWith(`${base}/patterns`)}>
        <span class="emoji">🌈</span>
        <span class="label">Patterns</span>
      </a>
      <a data-tour="interact" href="{base}/interact" class:active={$page.url.pathname.startsWith(`${base}/interact`)} class:cycle-dim={$cycleActive}>
        <span class="emoji">🖐️</span>
        <span class="label">Interact</span>
      </a>
      <a data-tour="editor" href="{base}/editor" class:active={$page.url.pathname.startsWith(`${base}/editor`)} class:cycle-dim={$cycleActive}>
        <span class="emoji">✏️</span>
        <span class="label">Edit</span>
      </a>
      <a data-tour="settings" href="{base}/settings" class:active={$page.url.pathname.startsWith(`${base}/settings`)}>
        <span class="emoji">⚙️</span>
        <span class="label">Settings</span>
      </a>
    </nav>
  </div>
  <Onboarding />
</SvelteFlowProvider>

<style>
  /* One look for every tab's title, subtitle and section headings (Devices, Patterns, Edit,
     Settings): the title centered, everything under it left-aligned, the same sizes. Pages use
     these classes rather than styling their own h1/h2, so they can't drift apart again. */
  :global(.page-title) { margin: 0; font-size: 1.75rem; font-weight: 700; line-height: 1.2; color: #fff; text-align: center; }
  :global(.page-subtitle) { margin: 0.25rem 0 0; font-size: 0.9rem; color: rgba(255, 255, 255, 0.8); text-align: left; }
  :global(.page-subtitle a) { color: inherit; }
  :global(.page-section) { margin: 1.5rem 0 0.75rem; font-size: 1.2rem; font-weight: 700; color: #fff; text-align: left; }

  /* Reset and base styles. The page itself never scrolls — html/body are locked to
     the viewport and only .content-area scrolls. This pins the bottom nav, kills the
     whole-app pan/rubber-band on iOS, and removes horizontal scrolling entirely. */
  :global(html), :global(body) {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    overflow: hidden;            /* no page scroll on either axis */
    overscroll-behavior: none;   /* no rubber-band / scroll chaining */
  }

  :global(body) {
    font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
    background: black;
    /* Disable Safari double-tap zoom and touch behaviors */
    touch-action: manipulation;
    -webkit-touch-callout: none;
    -webkit-user-select: none;
    user-select: none;
  }

  /* iOS Safari specific body adjustments */
  @supports (-webkit-touch-callout: none) {
    :global(body) {
      /* Fix for iOS Safari - use fill-available when supported */
      min-height: -webkit-fill-available;
    }
  }

  /* App container using CSS Grid - this is the bulletproof layout */
  .app-container {
    display: grid;
    grid-template-rows: 1fr auto;
    grid-template-areas:
      "content"
      "navigation";
    height: 100%;
    width: 100%;
    /* Handle safe areas properly. NOTE: no bottom inset here — the bottom nav paints all
       the way to the physical edge and absorbs the safe-area inset in its OWN padding
       (below), so the fullscreen pattern canvas can't show through a gap under the nav. */
    padding-top: env(safe-area-inset-top, 0px);
    padding-left: env(safe-area-inset-left, 0px);
    padding-right: env(safe-area-inset-right, 0px);
    box-sizing: border-box;
    /* Ensure proper stacking on iOS */
    position: relative;
    z-index: 0;
  }

  /* iOS Safari specific fixes for app container */
  @supports (-webkit-touch-callout: none) {
    .app-container {
      height: calc(var(--vh, 1vh) * 100);
    }
  }

  /* Keyboard up (see watchKeyboard): the app occupies exactly the visible area above the
     keyboard and the nav is hidden behind it, so the nav never rides up with the page. */
  :global(html.keyboard-open) .app-container {
    position: fixed;
    top: var(--kb-top, 0px);
    left: 0;
    height: var(--kb-height, 100%);
  }
  :global(html.keyboard-open) .bottom-nav { display: none; }

  /* Content area - this will naturally size to fill available space */
  .channel-banner {
    display: block; box-sizing: border-box; width: calc(100% - 16px); font-family: inherit; cursor: pointer; margin: 6px 8px 0; padding: 4px 10px; border-radius: 8px; text-align: center;
    font-size: 0.75rem; color: #fbbf24; background: #f59e0b1f; border: 1px solid #f59e0b55; text-decoration: none;
  }
  .content-area {
    grid-area: content;
    overflow-y: auto;
    overflow-x: hidden;
    -webkit-overflow-scrolling: touch; /* momentum scroll within the content only */
    overscroll-behavior: contain;      /* don't chain scroll to the locked body */
    min-height: 0;                     /* let the grid row shrink so this scrolls, not the page */
    /* Max width and centering for large screens */
    max-width: 1000px;
    margin: 0 auto;
    width: 100%;
    box-sizing: border-box;
    /* Text styles */
    color: white;
    /* Purple gradient background for the main content area */
    background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  }

  /* Bottom navigation - fixed height, takes only what it needs */
  .bottom-nav {
    grid-area: navigation;
    display: flex;
    /* Tabs share the width on a phone; on a wide screen each stops at 200px and the row
       stays centered under the (1000px) page instead of spreading to the window's edges. */
    justify-content: center;
    align-items: stretch;
    background: rgba(0, 0, 0, 0.95);
    backdrop-filter: blur(20px);
    border-top: 1px solid rgba(255, 255, 255, 0.1);
    /* Extend the nav background to the physical bottom edge; keep its content (labels)
       above the home indicator / curved corners by absorbing the safe-area inset here. */
    padding: 0.75rem 0.5rem calc(0.75rem + env(safe-area-inset-bottom, 0px));
    box-sizing: border-box;
    min-height: 60px;
    /* Ensure it stays at bottom on all devices */
    position: relative;
  }
  
  /* Dimmed while Cycle is on: Edit/Interact are Live actions that don't apply during a
     cycle (tapping still works — it exits Cycle — matching the dimmed Patterns list). */
  .bottom-nav a.cycle-dim { opacity: 0.4; }

  /* Navigation links */
  .bottom-nav a {
    color: rgba(255, 255, 255, 0.7);
    text-decoration: none;
    padding: 0.75rem 0.5rem;
    font-size: 0.85rem;
    position: relative;
    border-radius: 12px;
    font-weight: 500;
    flex: 1;
    max-width: 200px;
    text-align: center;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-width: 0;
    box-sizing: border-box;
  }
  
  .bottom-nav a.active {
    font-weight: 900;
    color: white;
    background: rgba(102, 126, 234, 0.3);
    backdrop-filter: blur(10px);
    border: 1px solid rgba(102, 126, 234, 0.5);
    box-shadow: 0 2px 8px rgba(102, 126, 234, 0.2);
  }
  
  /* Emoji and label styles */
  .bottom-nav .emoji {
    font-size: 1.2rem;
    margin-bottom: 0.2rem;
    display: block;
  }
  
  .bottom-nav .label {
    font-size: 0.85rem;
    display: block;
  }
  
  /* Mobile responsive navigation */
  @media (max-width: 480px) {
    .bottom-nav a {
      padding: 0.5rem 0.25rem;
    }
    
    .bottom-nav .emoji {
      font-size: 1rem;
      margin-bottom: 0.15rem;
    }
    
    .bottom-nav .label {
      font-size: 0.75rem;
    }
  }
  
  @media (max-width: 320px) {
    .bottom-nav a {
      padding: 0.5rem 0.1rem;
    }
    
    .bottom-nav .emoji {
      font-size: 0.9rem;
      margin-bottom: 0.1rem;
    }
    
    .bottom-nav .label {
      font-size: 0.7rem;
    }
  }
  
  /* Emoji+badge wrapper: gives the badge a positioning context tied to the lightbulb,
     so the count sits just off the emoji's top-right instead of the tab's corner. */
  .emoji-wrap {
    position: relative;
    display: inline-block;
    line-height: 1;
  }

  /* Badge styles */
  .badge {
    position: absolute;
    top: -7px;
    /* Anchor the badge's LEFT edge at the bulb's right edge so it sits up-and-right
       with only a small corner overlap — not centered over the glyph. */
    left: calc(100% - 4px);
    padding: 2px;
    border-radius: 50%;
    font-size: 0.7rem;
    color: #fff;
    min-width: 18px;
    min-height: 18px;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    font-weight: 600;
    pointer-events: none;
    width: auto;
    height: 18px;
    line-height: 1;
  }
  
  .badge:not(:empty) {
    padding: 2px 6px;
    border-radius: 9px;
  }
  
  .badge[data-single-digit="true"] {
    border-radius: 50%;
    padding: 2px;
    min-width: 18px;
    width: 18px;
  }
  
  .badge.green {
    background-color: #16a34a;
    box-shadow: 0 0 8px rgba(22, 163, 74, 0.4);
  }
  
  .badge.red {
    background-color: #dc2626;
    box-shadow: 0 0 8px rgba(220, 38, 38, 0.4);
  }


  /* Remove all global main styling since we now have proper layout */
  :global(main) {
    /* Reset any previous global styles */
    margin: 0 !important;
    padding: 0 1rem 1rem 1rem !important; /* top: 0, right: 1rem, bottom: 1rem, left: 1rem */
    max-width: none !important;
    min-height: auto !important;
    color: inherit !important;
    box-sizing: border-box !important;
  }
</style>
