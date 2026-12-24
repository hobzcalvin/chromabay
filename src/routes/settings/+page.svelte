<script lang="ts">
  import { openProblemReport } from '$lib/feedback';
  import {
    authUser, authReady, isConfigured, recoveryMode,
    signIn, signUp, signOut, sendPasswordReset, updatePassword, resendConfirmation,
    getDisplayName, updateDisplayName, deleteAccount,
  } from '$lib/stores/authStore';
  import { startOnboarding } from '$lib/stores/onboardingStore';
  import { Capacitor } from '@capacitor/core';
  import ChannelSwitcher from '$lib/components/ChannelSwitcher.svelte';
  import PasswordInput from '$lib/components/PasswordInput.svelte';

  // Inside the iOS app, a link to its own App Store page is pointless.
  const showAppStore = !Capacitor.isNativePlatform();

  // Account deletion (App Store 5.1.1(v)). Two-step: a button reveals a confirm, so it can't be
  // triggered by one accidental tap.
  let confirmingDelete = false;
  let deleting = false;
  let deleteMsg = '';
  async function doDeleteAccount() {
    deleting = true; deleteMsg = '';
    try {
      const res = await deleteAccount();
      // On success the auth state clears → the signed-out view renders automatically.
      if (!res.ok) deleteMsg = 'Couldn’t delete account: ' + (res.error ?? 'failed');
      else confirmingDelete = false;
    } finally { deleting = false; }
  }

  type Mode = 'in' | 'up' | 'reset';
  let mode: Mode = 'in';
  let email = '';
  let password = '';
  let newPassword = '';
  let busy = false;
  let error = '';
  let notice = '';
  let showResend = false; // offer "resend confirmation" after a genuinely-new signup

  // Public display name (shown next to patterns you publish). Loaded when signed in.
  let displayName = '';
  let displayNameLoadedFor = '';
  let savingName = false;
  let nameMsg = '';
  $: if ($authUser && $authUser.id !== displayNameLoadedFor) {
    displayNameLoadedFor = $authUser.id;
    getDisplayName().then((n) => { displayName = n; });
  }
  async function saveDisplayName() {
    savingName = true; nameMsg = '';
    try {
      const res = await updateDisplayName(displayName);
      nameMsg = res.ok ? 'Saved.' : 'Error: ' + (res.error ?? 'failed');
    } finally { savingName = false; }
  }

  function setMode(m: Mode) { mode = m; error = ''; notice = ''; showResend = false; }

  async function submit() {
    error = ''; notice = ''; showResend = false; busy = true;
    try {
      if (mode === 'up') {
        const { needsConfirm, alreadyRegistered } = await signUp(email, password);
        if (alreadyRegistered) {
          notice = 'That email is already registered. Try signing in, or reset your password below.';
          mode = 'in';
        } else if (needsConfirm) {
          notice = 'Account created. Check your email for a confirmation link (from ChromaBay / grant@revoltlabs.co — check spam), then sign in.';
          showResend = true;
          mode = 'in';
        } else {
          notice = 'Account created and signed in.';
        }
      } else if (mode === 'reset') {
        await sendPasswordReset(email);
        notice = 'If that email has an account, a password-reset link is on its way (check spam).';
      } else {
        await signIn(email, password);
      }
      password = '';
    } catch (e: any) {
      error = e?.message ?? String(e);
    } finally {
      busy = false;
    }
  }

  async function submitNewPassword() {
    error = ''; notice = ''; busy = true;
    try {
      await updatePassword(newPassword);
      newPassword = '';
      notice = 'Password updated.';
    } catch (e: any) {
      error = e?.message ?? String(e);
    } finally {
      busy = false;
    }
  }

  async function doResend() {
    error = ''; busy = true;
    try { await resendConfirmation(email); notice = 'Confirmation email resent.'; }
    catch (e: any) { error = e?.message ?? String(e); }
    finally { busy = false; }
  }

  const title = (m: Mode) => (m === 'up' ? 'Create account' : m === 'reset' ? 'Send reset link' : 'Sign in');
</script>

<main>
  <h1 class="page-title">Settings</h1>

  <h2 class="section">Account</h2>

  {#if !isConfigured}
    <p class="muted">Cloud sync isn't configured in this build.</p>
  {:else if !$authReady}
    <p class="muted">Loading…</p>
  {:else if $authUser && $recoveryMode}
    <div class="card">
      <h2 class="sub">Set a new password</h2>
      <form on:submit|preventDefault={submitNewPassword}>
        <label>New password
          <PasswordInput autocomplete="new-password" minlength={6} bind:value={newPassword} required />
        </label>
        <button class="btn primary" type="submit" disabled={busy}>{busy ? '…' : 'Update password'}</button>
      </form>
      {#if error}<p class="error">{error}</p>{/if}
      {#if notice}<p class="notice">{notice}</p>{/if}
    </div>
  {:else if $authUser}
    <div class="card">
      <p class="signed-in">Signed in as <strong>{$authUser.email ?? $authUser.id}</strong></p>
      <p class="muted">Your account carries your pattern library and device owner-keys across devices, and lets you publish to the gallery.</p>

      <label class="dn-label">Display name <span class="muted">— shown with patterns you publish</span></label>
      <div class="dn-row">
        <input class="dn-input" type="text" maxlength="40" placeholder="anon" bind:value={displayName} />
        <button class="btn primary" on:click={saveDisplayName} disabled={savingName}>{savingName ? '…' : 'Save'}</button>
      </div>
      {#if nameMsg}<p class="muted">{nameMsg}</p>{/if}

      <button class="btn" on:click={signOut}>Sign out</button>
      <p class="muted">On devices you own, this app can do only what you let others do, until you sign in again.</p>
    </div>

    <div class="card danger">
      <p class="dn-label">Delete account</p>
      <p class="muted">Permanently deletes your account and all cloud data — synced library, device owner-keys, and any patterns you published to the gallery. This can't be undone. (Patterns saved only on this device stay.)</p>
      <p class="muted">Secured any devices? Turn that off first (device settings, Connection). Once the account is gone, only a reset on the device itself gets you back in.</p>
      {#if !confirmingDelete}
        <button class="btn danger-btn" on:click={() => { confirmingDelete = true; deleteMsg = ''; }}>Delete account</button>
      {:else}
        <p class="confirm-q">Delete your account permanently?</p>
        <div class="dn-row">
          <button class="btn danger-btn" on:click={doDeleteAccount} disabled={deleting}>{deleting ? 'Deleting…' : 'Yes, delete permanently'}</button>
          <button class="btn" on:click={() => (confirmingDelete = false)} disabled={deleting}>Cancel</button>
        </div>
      {/if}
      {#if deleteMsg}<p class="muted err">{deleteMsg}</p>{/if}
    </div>
  {:else}
    <p class="muted">Optional — everything works without an account. Signing in syncs your patterns and devices across your phone and the web, and unlocks the gallery.</p>
    <div class="card" data-tour-target="signin">
      {#if mode !== 'reset'}
        <div class="tabs">
          <button class:sel={mode === 'in'} on:click={() => setMode('in')}>Sign in</button>
          <button class:sel={mode === 'up'} on:click={() => setMode('up')}>Create account</button>
        </div>
      {:else}
        <h2 class="sub">Reset your password</h2>
      {/if}

      <form on:submit|preventDefault={submit}>
        <label>Email
          <input type="email" autocomplete="email" bind:value={email} required />
        </label>
        {#if mode !== 'reset'}
          <label>Password
            <PasswordInput autocomplete={mode === 'up' ? 'new-password' : 'current-password'} minlength={6} bind:value={password} required />
          </label>
        {/if}
        <button class="btn primary" type="submit" disabled={busy}>{busy ? '…' : title(mode)}</button>
      </form>

      <div class="links">
        {#if mode === 'in'}
          <button class="link" on:click={() => setMode('reset')}>Forgot password?</button>
        {:else if mode === 'reset'}
          <button class="link" on:click={() => setMode('in')}>← Back to sign in</button>
        {/if}
        {#if showResend}
          <button class="link" on:click={doResend} disabled={busy}>Resend confirmation email</button>
        {/if}
      </div>

      {#if error}<p class="error">{error}</p>{/if}
      {#if notice}<p class="notice">{notice}</p>{/if}
    </div>
  {/if}

  <h2 class="section">Help</h2>
  <div class="card">
    <div class="btn-row">
      <button class="btn" on:click={startOnboarding}>Replay welcome tour</button>
      <button class="btn" on:click={openProblemReport}>Report a problem</button>
      <a class="btn" href="https://github.com/hobzcalvin/chromabay" target="_blank" rel="noopener">Source on GitHub</a>
      {#if showAppStore}
        <a class="btn" href="https://apps.apple.com/us/app/chromabay/id6781765952" target="_blank" rel="noopener">Get the iOS app</a>
      {/if}
    </div>
    <p class="muted fine">
      ChromaBay is free software under the
      <a href="https://github.com/hobzcalvin/chromabay/blob/main/LICENSE" target="_blank" rel="noopener">GPL-3.0</a>.
      Source, issues and contributions:
      <a href="https://github.com/hobzcalvin/chromabay" target="_blank" rel="noopener">github.com/hobzcalvin/chromabay</a>
    </p>
  </div>

  <h2 class="section">Gallery</h2>
  <div class="card video">
    {#if showAppStore}
      <iframe
        src="https://www.youtube-nocookie.com/embed/mXanKMap3JE"
        title="ChromaBay video"
        allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
        referrerpolicy="strict-origin-when-cross-origin"
        allowfullscreen
      ></iframe>
    {:else}
      <!-- In the native app the page's origin is capacitor://localhost (iOS) or a local http
           host, so YouTube's embed gets no usable Referer and refuses to play ("Error 153").
           Show the thumbnail and hand off to YouTube instead. -->
      <a class="video-link" href="https://www.youtube.com/watch?v=mXanKMap3JE" target="_blank" rel="noopener" aria-label="Watch the ChromaBay video on YouTube">
        <img src="https://i.ytimg.com/vi/mXanKMap3JE/hqdefault.jpg" alt="ChromaBay video" loading="lazy" />
        <span class="play" aria-hidden="true">▶</span>
      </a>
    {/if}
  </div>
  <ChannelSwitcher />
</main>

<style>
  .sub { margin: 0 0 1rem; font-size: 1.1rem; }
  .muted { color: rgba(255,255,255,0.8); font-size: 0.9rem; line-height: 1.4; margin: 0 0 1rem; }
  .card { background: rgba(0,0,0,0.35); border: 1px solid rgba(255,255,255,0.12); border-radius: 12px; padding: 1rem; max-width: 420px; }
  .tabs { display: flex; gap: 0.5rem; margin-bottom: 1rem; }
  .tabs button { flex: 1; padding: 0.5rem; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); border-radius: 8px; color: rgba(255,255,255,0.7); cursor: pointer; font-weight: 600; }
  .tabs button.sel { background: rgba(102,126,234,0.35); border-color: rgba(102,126,234,0.6); color: #fff; }
  form { display: flex; flex-direction: column; gap: 0.75rem; }
  label { display: flex; flex-direction: column; gap: 0.25rem; font-size: 0.85rem; color: rgba(255,255,255,0.85); }
  input, label :global(.pw-input) { padding: 0.6rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15); background: rgba(0,0,0,0.3); color: #fff; font-size: 1rem; }
  .dn-label { display: block; margin: 0.75rem 0 0.35rem; font-weight: 600; }
  .dn-row { display: flex; gap: 0.5rem; align-items: center; }
  .dn-input { flex: 1; }
  .btn { padding: 0.6rem 1rem; border-radius: 8px; border: 1px solid rgba(255,255,255,0.15); background: rgba(255,255,255,0.08); color: #fff; cursor: pointer; font-weight: 600; }
  .btn.primary { background: rgba(102,126,234,0.5); border-color: rgba(102,126,234,0.7); }
  .btn:disabled { opacity: 0.6; cursor: default; }
  .links { display: flex; justify-content: space-between; gap: 0.5rem; margin-top: 0.75rem; flex-wrap: wrap; }
  .link { background: none; border: none; color: #93c5fd; cursor: pointer; font-size: 0.82rem; padding: 0; text-decoration: underline; }
  .link:disabled { opacity: 0.6; cursor: default; }
  .signed-in { font-size: 1rem; margin: 0 0 0.5rem; }
  .error { color: #fca5a5; font-size: 0.85rem; margin: 0.75rem 0 0; }
  .notice { color: #86efac; font-size: 0.85rem; margin: 0.75rem 0 0; }
  .card.danger { margin-top: 1rem; border-color: rgba(239,68,68,0.4); }
  .btn.danger-btn { background: rgba(239,68,68,0.25); border-color: rgba(239,68,68,0.6); }
  .confirm-q { font-weight: 600; margin: 0 0 0.5rem; }
  .err { color: #fca5a5; }
  .btn-row { display: flex; flex-wrap: wrap; gap: 0.5rem; }
  a.btn { text-decoration: none; font-size: 0.85rem; }
  .section { margin: 1.5rem 0 0.75rem; font-size: 1.2rem; }
  .card.video { padding: 0; overflow: hidden; }
  .video iframe { display: block; width: 100%; aspect-ratio: 16 / 9; border: 0; }
  .video-link { position: relative; display: block; aspect-ratio: 16 / 9; background: #000; }
  .video-link img { display: block; width: 100%; height: 100%; object-fit: cover; }
  .video-link .play { position: absolute; inset: 0; margin: auto; width: 68px; height: 48px; border-radius: 12px; background: rgba(255,0,0,0.9); color: #fff; font-size: 1.4rem; display: flex; align-items: center; justify-content: center; }
  .fine { font-size: 0.8rem; margin: 0.75rem 0 0; }
  .fine a { color: #93c5fd; }
</style>
