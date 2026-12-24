<script lang="ts">
  // A dialog over the whole app. Escape, or a click outside it, cancels unless it's busy.
  import type { Snippet } from 'svelte';
  let { title, busy = false, onCancel, children, actions }: {
    title: string; busy?: boolean; onCancel: () => void; children: Snippet; actions: Snippet;
  } = $props();

  const titleId = $props.id();
  const cancel = () => { if (!busy) onCancel(); };

  // On <body>, out of any card's stacking and clipping; focus goes in, and back where it was.
  function open(node: HTMLElement) {
    const before = document.activeElement as HTMLElement | null;
    document.body.appendChild(node);
    node.querySelector<HTMLElement>('[role="dialog"]')?.focus();
    return { destroy() { node.remove(); before?.focus?.(); } };
  }
  function keydown(e: KeyboardEvent) {
    if (e.key === 'Escape') { cancel(); return; }
    if (e.key !== 'Tab') return;
    const all = [...(e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), a[href]')];
    if (!all.length) return;
    const at = all.indexOf(document.activeElement as HTMLElement);
    if (e.shiftKey ? at <= 0 : at === all.length - 1) { e.preventDefault(); all[e.shiftKey ? all.length - 1 : 0].focus(); }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions (keys are the dialog's; the backdrop is a shortcut for Cancel) -->
<div class="overlay" use:open onclick={(e) => { if (e.target === e.currentTarget) cancel(); }} onkeydown={keydown}>
  <div class="dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabindex="-1">
    <h2 id={titleId}>{title}</h2>
    {@render children()}
    <div class="actions">{@render actions()}</div>
  </div>
</div>

<style>
  /* As PublishTermsDialog. */
  .overlay {
    position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center;
    padding: 1rem; background: rgba(0, 0, 0, 0.7); backdrop-filter: blur(3px);
  }
  .dialog {
    max-width: 440px; width: 100%; max-height: 90vh; overflow-y: auto; box-sizing: border-box;
    background: #1f1b3a; color: #f9fafb; border-radius: 14px; padding: 1.25rem; text-align: left;
    box-shadow: 0 10px 40px rgba(0, 0, 0, 0.5); font-size: 0.92rem; line-height: 1.45; outline: none;
  }
  h2 { margin: 0 0 0.75rem; font-size: 1.15rem; }
  .dialog :global(p) { margin: 0 0 0.7rem; }
  .dialog :global(ul) { margin: 0 0 0.7rem; padding-left: 1.2rem; }
  .dialog :global(li) { margin-bottom: 0.3rem; }
  .dialog :global(.warn) { color: #fcd34d; }
  .dialog :global(.err) { color: #fca5a5; }
  .dialog :global(.ok-note) { color: #86efac; }
  .dialog :global(a) { color: #8ab4ff; }
  .actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: 0.5rem; margin-top: 1rem;
    position: sticky; bottom: -1.25rem; margin-bottom: -1.25rem; padding: 0.75rem 0 1.25rem; background: #1f1b3a; }
  .actions :global(button) {
    min-height: 44px; padding: 0 1rem; border-radius: 10px; font: inherit; font-weight: 600; cursor: pointer; border: none;
    background: rgba(255, 255, 255, 0.15); color: #fff;
  }
  .actions :global(button.go) { background: linear-gradient(135deg, #3b82f6, #1d4ed8); }
  .actions :global(button.danger) { background: linear-gradient(135deg, #ef4444, #b91c1c); }
  .actions :global(button:disabled) { opacity: 0.5; cursor: default; }
</style>
