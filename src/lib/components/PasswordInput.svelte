<script lang="ts">
  // A password box with the usual show/hide eye inside it, at the right edge. Other attributes
  // (autocomplete, minlength, required, placeholder…) go straight to the <input>. The input
  // carries class "pw-input": a parent styles it with `:global(.pw-input)`.
  //
  // `noSave`: a secret that is not this site's login (a WiFi password). A type=password box
  // makes the browser offer to save it, and whatever text box sits before it, as a username
  // and password for the site. So where the browser can mask a text box itself
  // (-webkit-text-security: Chrome, Safari, Edge, recent Firefox) it is a text box with the
  // dots drawn by CSS, which no browser treats as a login; password managers are told to
  // leave it alone too. Elsewhere it falls back to an ordinary password box.
  import type { HTMLInputAttributes } from 'svelte/elements';
  let { value = $bindable(''), noSave = false, ...rest }: { value?: string; noSave?: boolean } & Omit<HTMLInputAttributes, 'type' | 'value'> = $props();
  let show = $state(false);
  const cssMask = noSave && typeof CSS !== 'undefined' && CSS.supports?.('-webkit-text-security', 'disc');
  const type = $derived(show || cssMask ? 'text' : 'password');
  const ignore: Record<string, string> = noSave
    ? { autocomplete: 'off', 'data-1p-ignore': '', 'data-lpignore': 'true', 'data-bwignore': '', 'data-form-type': 'other' }
    : {};
</script>

<span class="pw">
  <input {...ignore} {...rest} class="pw-input" class:masked={cssMask && !show} {type} bind:value
    autocapitalize="none" autocorrect="off" spellcheck={false} />
  <button type="button" class="pw-eye" aria-label={show ? 'Hide password' : 'Show password'} aria-pressed={show}
    onclick={(e) => { e.preventDefault(); show = !show; }}>
    {#if show}
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>
    {:else}
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
    {/if}
  </button>
</span>

<style>
  .pw { position: relative; display: block; }
  .pw-input { width: 100%; box-sizing: border-box; padding-right: 2.4rem !important; }
  .pw-input.masked { -webkit-text-security: disc; }
  .pw-eye { position: absolute; right: 0.25rem; top: 50%; transform: translateY(-50%); display: flex; align-items: center; justify-content: center;
    width: 2rem; height: 2rem; padding: 0; border: 0; background: none; color: inherit; opacity: 0.65; cursor: pointer; }
  .pw-eye:hover, .pw-eye[aria-pressed='true'] { opacity: 1; }
</style>
