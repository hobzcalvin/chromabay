<script lang="ts">
  // The gallery publishing terms, shown before someone's first publish (and again whenever
  // PUBLISH_TERMS_VERSION goes up). Agreeing is recorded on the profile; the database refuses
  // publishes from anyone who hasn't (documentation/GALLERY_MODERATION.md).
  function portal(node: HTMLElement) { document.body.appendChild(node); return { destroy() { node.remove(); } }; }

  let { onAgree, onCancel }: { onAgree: () => void | Promise<void>; onCancel: () => void } = $props();
  let checked = $state(false);
  let busy = $state(false);

  async function agree() {
    busy = true;
    try { await onAgree(); } finally { busy = false; }
  }
</script>

<div class="terms-overlay" use:portal role="presentation" onclick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
  <div class="terms" role="dialog" aria-modal="true" aria-labelledby="terms-title">
    <h2 id="terms-title">Sharing to the gallery</h2>
    <p>Patterns in the gallery are public. Anyone can see, play, copy and change a pattern you share.</p>
    <p>Everything in a pattern counts: its name, text, shapes and code. Don't share patterns that contain:</p>
    <ul>
      <li>sexual or obscene words or images</li>
      <li>hate, harassment, threats, or slurs against anyone</li>
      <li>anything illegal, or that encourages harm to people or animals</li>
      <li>someone else's personal information</li>
      <li>logos, art or text you don't have the right to share</li>
      <li>spam or ads</li>
    </ul>
    <p>
      Anyone can report a pattern. A reported pattern is hidden until a moderator reviews it, and
      moderators remove patterns that break these rules. We may close accounts that keep breaking
      them, and we report illegal content to the authorities.
    </p>
    <label class="agree">
      <input type="checkbox" bind:checked />
      I agree to these rules for everything I share.
    </label>
    <div class="actions">
      <button class="cancel" onclick={onCancel} disabled={busy}>Cancel</button>
      <button class="ok" onclick={agree} disabled={!checked || busy}>{busy ? '…' : 'Agree and share'}</button>
    </div>
  </div>
</div>

<style>
  .terms-overlay {
    position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
    padding: 1rem; background: rgba(0, 0, 0, 0.7); backdrop-filter: blur(3px);
  }
  .terms {
    max-width: 440px; width: 100%; max-height: 90vh; overflow-y: auto;
    background: #1f1b3a; color: #f9fafb; border-radius: 14px; padding: 1.25rem;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5); font-size: 0.92rem; line-height: 1.45;
  }
  h2 { margin: 0 0 0.75rem; font-size: 1.15rem; }
  p { margin: 0 0 0.7rem; }
  ul { margin: 0 0 0.7rem; padding-left: 1.2rem; }
  li { margin-bottom: 0.2rem; }
  .agree { display: flex; gap: 0.5rem; align-items: flex-start; margin: 0.9rem 0; font-weight: 600; cursor: pointer; }
  .agree input { margin-top: 0.2rem; width: 18px; height: 18px; flex: none; }
  .actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
  .actions button { min-height: 44px; padding: 0 1rem; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; border: none; }
  .cancel { background: rgba(255, 255, 255, 0.15); color: #fff; }
  .ok { background: linear-gradient(135deg, #3b82f6, #1d4ed8); color: #fff; }
  .actions button:disabled { opacity: 0.5; cursor: default; }
</style>
