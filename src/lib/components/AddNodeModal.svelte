<script lang="ts">
  // Full-screen Add-Node picker, in three sections: "Generators" (make a look from nothing),
  // "Special" (generators driven by something outside the pattern: the mic, the motion
  // sensor, the clock; plus test images) and "Modifiers" (transform one or two inputs).
  // Each is shown with a LIVE WASM preview:
  // generators render their canonical default look; modifiers run on a canonical duck image
  // (Blend also gets the RGB venn as its second input). Pick one to add it; Esc / backdrop
  // / × to dismiss.
  import OperatorPreview from './OperatorPreview.svelte';
  import { isGeneratorType } from '$lib/operatorArity';
  import { myNodes, loadMyNodes, deleteMyNode, type MyNode } from '$lib/stores/myNodesStore';
  import { scriptNodeValues } from '$lib/script/nodeParams';

  let {
    open = false,
    nodeTypes = [],
    onSelect,
    onClose
  }: {
    open?: boolean;
    nodeTypes?: any[];
    onSelect: (nodeType: any) => void;
    onClose: () => void;
  } = $props();

  // A generator (arity 0 — no image input) is a pattern SOURCE, previewed on black; a modifier
  // (arity >= 1) runs on a canonical duck image. Same distinction as input arity, so we share
  // the single generator list in operatorArity.ts (keep new operators in sync there).
  const isGeneratorOp = (type: string) => isGeneratorType(type);

  const ops = $derived(nodeTypes.filter((n) => n && n.type && n.type !== 'output'));
  // Special generators, in this order: Code (a program; its inputs are optional), sound,
  // motion, time, then test images. They're still
  // generators (no image input); they get their own section so Generators stays about looks.
  const SPECIAL = ['script', 'audio', 'motion', 'sand', 'fluid', 'gforce', 'clock', 'test', 'venn'];
  const byName = (a: any, b: any) => String(a.name).localeCompare(String(b.name));
  const sections = $derived(open ? [
    { title: 'Generators', gen: true,
      list: ops.filter((n) => isGeneratorOp(n.type) && !SPECIAL.includes(n.type)).sort(byName) },
    { title: 'Special', hint: 'your own code, sound, motion, time, test images', gen: true,
      list: ops.filter((n) => SPECIAL.includes(n.type)).sort((a, b) => SPECIAL.indexOf(a.type) - SPECIAL.indexOf(b.type)) },
    // Blend first: it's how two chains become one, the modifier reached for most.
    { title: 'Modifiers', gen: false,
      list: ops.filter((n) => !isGeneratorOp(n.type) && !SPECIAL.includes(n.type)).sort((a, b) => (b.type === 'blend' ? 1 : 0) - (a.type === 'blend' ? 1 : 0) || byName(a, b)) },
  ].filter((sec) => sec.list.length > 0) : []);

  // My nodes: saved, named Code nodes (myNodesStore.ts). Each is added as a Code node that
  // starts from its saved program.
  $effect(() => { if (open) void loadMyNodes(); });
  const scriptType = $derived(ops.find((n) => n.type === 'script'));
  const mine = $derived(open && scriptType ? $myNodes.map((n) => ({ node: n, preset: scriptNodeValues(n.src) })) : []);
  let confirmDelete = $state<string | null>(null);
  function pickMine(n: { node: MyNode; preset: Record<string, any> }) {
    pick({ ...scriptType, name: n.node.name, preset: n.preset });
  }
  function removeMine(e: MouseEvent, id: string) {
    e.stopPropagation();
    if (confirmDelete !== id) { confirmDelete = id; setTimeout(() => { if (confirmDelete === id) confirmDelete = null; }, 3000); return; }
    confirmDelete = null;
    void deleteMyNode(id);
  }

  function pick(nodeType: any) {
    onSelect(nodeType);
    onClose();
  }
</script>

<svelte:window onkeydown={(e) => { if (open && e.key === 'Escape') onClose(); }} />

{#if open}
  <div
    class="addnode-overlay"
    role="button"
    tabindex="-1"
    onclick={(e) => { if (e.target === e.currentTarget) onClose(); }}
    onkeydown={() => {}}
  >
    <div class="addnode-panel">
      <header class="addnode-header">
        <h2>Add Node</h2>
        <button class="addnode-close" aria-label="Close" onclick={onClose}>×</button>
      </header>

      <div class="addnode-scroll">
        {#if mine.length}
          <section>
            <h3>My nodes<span class="addnode-hint">Code nodes you named and saved</span></h3>
            <div class="addnode-grid">
              {#each mine as m (m.node.id)}
                <div class="op-card-wrap">
                  <button class="op-card" onclick={() => pickMine(m)} title={m.node.name}>
                    <OperatorPreview op="script" isGenerator={true} preset={m.preset} />
                    <span class="op-name">{m.node.name}</span>
                  </button>
                  <button class="op-remove" class:confirm={confirmDelete === m.node.id} onclick={(e) => removeMine(e, m.node.id)}
                    aria-label={`Remove ${m.node.name} from My nodes`} title="Remove from My nodes">{confirmDelete === m.node.id ? 'Remove?' : '×'}</button>
                </div>
              {/each}
            </div>
          </section>
        {/if}
        {#each sections as section (section.title)}
          <section>
            <h3>{section.title}{#if section.hint}<span class="addnode-hint">{section.hint}</span>{/if}</h3>
            <div class="addnode-grid">
              {#each section.list as nodeType (nodeType.type)}
                <button class="op-card" onclick={() => pick(nodeType)} title={nodeType.name}>
                  {#if open}
                    <OperatorPreview op={nodeType.type} isGenerator={section.gen} />
                  {/if}
                  <span class="op-name">{nodeType.name}</span>
                </button>
              {/each}
            </div>
          </section>
        {/each}
      </div>
    </div>
  </div>
{/if}

<style>
  .addnode-overlay {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(3px);
    z-index: 3000;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 3.5vh 3vw; /* leave the dimmed editor visible around the panel */
  }
  /* A floating card, not a full-bleed takeover — so it reads as "on top of" the editor. */
  .addnode-panel {
    width: 100%;
    max-width: 1000px;
    max-height: 92vh;
    background: #14161c;
    display: flex;
    flex-direction: column;
    border: 1px solid rgba(255, 255, 255, 0.12);
    border-radius: 14px;
    box-shadow: 0 24px 70px rgba(0, 0, 0, 0.7);
    overflow: hidden;
  }
  .addnode-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 1rem 1.25rem;
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    flex: 0 0 auto;
  }
  .addnode-header h2 {
    margin: 0;
    font-size: 1.25rem;
  }
  .addnode-close {
    background: none;
    border: none;
    color: #aaa;
    font-size: 1.8rem;
    line-height: 1;
    cursor: pointer;
    padding: 0 0.5rem;
  }
  .addnode-close:hover { color: #fff; }

  .addnode-scroll {
    overflow-y: auto;
    padding: 1rem 1.25rem 2rem;
    flex: 1 1 auto;
  }
  section { margin-bottom: 1.75rem; }
  section h3 {
    margin: 0 0 0.75rem;
    font-size: 0.8rem;
    text-transform: uppercase;
    letter-spacing: 0.08em;
    color: #8a90a0;
  }
  .addnode-hint {
    margin-left: 0.6em;
    text-transform: none;
    letter-spacing: normal;
    font-weight: normal;
    color: #5d6272;
  }
  .addnode-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(140px, 1fr));
    gap: 0.85rem;
  }
  .op-card {
    display: flex;
    flex-direction: column;
    gap: 0.4rem;
    padding: 0.5rem;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 8px;
    cursor: pointer;
    color: #fff;
    transition: border-color 0.12s, background 0.12s, transform 0.06s;
  }
  .op-card:hover {
    border-color: var(--accent-color, #667eea);
    background: rgba(102, 126, 234, 0.12);
  }
  .op-card:active { transform: scale(0.98); }
  .op-card-wrap { position: relative; display: flex; }
  .op-card-wrap .op-card { flex: 1; min-width: 0; }
  .op-remove {
    position: absolute; top: 4px; right: 4px; min-width: 22px; height: 22px; padding: 0 6px;
    border-radius: 11px; border: 1px solid rgba(255, 255, 255, 0.18); background: rgba(0, 0, 0, 0.6);
    color: #ccd; font-size: 0.8rem; line-height: 1; cursor: pointer;
  }
  .op-remove.confirm { background: #7a2630; border-color: #b8414f; color: #fff; }
  .op-name {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: 0.85rem;
    font-weight: 600;
    text-align: center;
  }
</style>
