<script lang="ts">
  import { serializeCurrentPattern, nodeTypesStore } from '$lib/flowStore';
  import { 
    currentPattern,
    currentPatternName,
    saveCurrentPattern,
    saveAsPattern,
    renameCurrentPattern,
    deleteCurrentPattern,
    patternNameExists,
    suggestPatternName,
    createEmptyPattern
  } from '$lib/stores/patternsStore';
  import { syncPatternToAllDevices } from '$lib/ble';
  import { buildPatternLink } from '$lib/shareLink';
  import { contentHash } from '$lib/gallery';
  import { authUser } from '$lib/stores/authStore';
  import { get } from 'svelte/store';
  import AddNodeModal from './AddNodeModal.svelte';
  import { flowNodes, nodeParameters } from '$lib/flowStore';
  import { modulators } from '$lib/stores/modulatorStore';
  import { liveUsesAudio, liveUsesMotion, withAudioMark, liveNodeTypes } from '$lib/patternAudio';
  
  // Props for Add Node functionality (NODE_TYPES removed - using store instead)
  let { showAddNodeDropdown = $bindable(false), addNodeDropdownRef = $bindable(), handleAddNode } = $props();
  
  // Mirror the store as a derived value. Previously this was a $state written
  // inside an $effect that also READ it (via nodeTypes.length in the log) — a
  // self-referential effect that re-triggered itself endlessly, spamming
  // "nodeTypes updated" and finally throwing effect_update_depth_exceeded, which
  // froze the whole page. $derived is the correct, loop-free pattern.
  let nodeTypes = $derived($nodeTypesStore);
  
  // Action dropdown state
  let showDropdown = $state(false);
  let dropdownRef: HTMLDivElement;
  
  // Dialog states
  let showDuplicateDialog = $state(false);
  let showNewDialog = $state(false);
  let showRenameDialog = $state(false);
  
  // Dialog inputs
  let duplicateName = $state('');
  let newName = $state('');
  let renameName = $state('');
  
  let linkCopied = $state(false);
  async function handleCopyLink() {
    try {
      const p = serializeCurrentPattern();
      // Stamp attribution so the link carries credit: keep an existing author (an unchanged
      // import stays theirs); otherwise credit the sharer. sourceHash is the content id used to
      // find + upvote the matching gallery entry when someone opens the link.
      const meta = { ...(p.meta ?? {}) };
      if (!meta.author) meta.author = get(authUser)?.id;
      if (!meta.sourceHash) meta.sourceHash = await contentHash(p);
      const link = buildPatternLink({ ...p, meta });
      await navigator.clipboard.writeText(link);
      linkCopied = true;
      setTimeout(() => { linkCopied = false; }, 1800);
    } catch (e) {
      console.error('Copy link failed:', e);
      alert('Could not copy the link.');
    }
    showDropdown = false;
  }

  // Reactive current pattern name
  let patternName = $state('');
  currentPatternName.subscribe(name => {
    patternName = name;
  });
  // Shown with 🎤 while the pattern reacts to sound; follows edits as they happen.
  const liveTypes = $derived(liveNodeTypes($flowNodes, $nodeParameters));
  const liveShapes = $derived([...$modulators.values()].flatMap((m) => [...m.values()].map((c) => c.shape)));
  const shownName = $derived(withAudioMark(patternName, liveUsesAudio(liveTypes, liveShapes), liveUsesMotion(liveTypes, liveShapes)));
  
  // Close dropdown when clicking outside
  function handleOutsideClick(event: MouseEvent) {
    if (dropdownRef && !dropdownRef.contains(event.target as Node)) {
      showDropdown = false;
    }
  }
  
  $effect(() => {
    if (showDropdown) {
      document.addEventListener('click', handleOutsideClick);
    } else {
      document.removeEventListener('click', handleOutsideClick);
    }
    
    return () => {
      document.removeEventListener('click', handleOutsideClick);
    };
  });
  
  // Focus a dialog's name field with its text selected, once it's on screen.
  function focusSelect(el: HTMLInputElement) {
    requestAnimationFrame(() => { el.focus(); el.select(); });
  }

  // Actions
  function handleNew() {
    newName = suggestPatternName(); // pre-selected: Enter accepts it, typing replaces it
    showNewDialog = true;
    showDropdown = false;
  }
  
  function handleDuplicate() {
    duplicateName = `Copy of ${patternName}`;
    showDuplicateDialog = true;
    showDropdown = false;
  }
  
  function handleRename() {
    renameName = patternName;
    showRenameDialog = true;
    showDropdown = false;
  }
  
  function handleDelete() {
    if (window.confirm(`Are you sure you want to delete "${patternName}"?\n\nThis action cannot be undone.`)) {
      confirmDelete();
    }
    showDropdown = false;
  }
  
  // Dialog actions
  async function confirmNew() {
    if (!newName.trim()) return;
    
    // Check if name already exists
    if (patternNameExists(newName.trim())) {
      if (!confirm(`A pattern named "${newName.trim()}" already exists. Do you want to overwrite it?`)) {
        return;
      }
    }
    
    try {
      // Create empty pattern and switch to it
      const emptyPattern = createEmptyPattern(newName.trim());
      await saveAsPattern(emptyPattern, newName.trim());
      
      // Load the empty pattern into the editor (which also pushes it to connected devices)
      const { loadSerializedPattern } = await import('$lib/flowStore');
      await loadSerializedPattern(emptyPattern);
      
      showNewDialog = false;
      newName = '';
    } catch (error: any) {
      console.error('Failed to create new pattern:', error);
      alert('Failed to create new pattern: ' + (error?.message || 'Unknown error'));
    }
  }
  
  async function confirmDuplicate() {
    if (!duplicateName.trim()) return;
    
    // Check if name already exists
    if (patternNameExists(duplicateName.trim())) {
      if (!confirm(`A pattern named "${duplicateName.trim()}" already exists. Do you want to overwrite it?`)) {
        return;
      }
    }
    
    try {
      // Duplicate current pattern
      const serialized = serializeCurrentPattern(duplicateName.trim());
      await saveAsPattern(serialized, duplicateName.trim());
      // Sync pattern to all connected devices
      try {
        await syncPatternToAllDevices();
      } catch (syncError) {
        console.error('Failed to sync pattern to devices:', syncError);
      }
      showDuplicateDialog = false;
      duplicateName = '';
    } catch (error: any) {
      console.error('Failed to duplicate pattern:', error);
      alert('Failed to duplicate pattern: ' + (error?.message || 'Unknown error'));
    }
  }
  
  async function confirmRename() {
    if (!renameName.trim()) return;
    
    // Check if name already exists
    if (renameName.trim() === patternName) { showRenameDialog = false; return; }
    if (patternNameExists(renameName.trim())) {
      if (!confirm(`A pattern named "${renameName.trim()}" already exists. Do you want to overwrite it?`)) {
        return;
      }
    }
    
    try {
      await renameCurrentPattern(renameName.trim());
      // Sync pattern to all connected devices
      try {
        await syncPatternToAllDevices();
      } catch (syncError) {
        console.error('Failed to sync pattern to devices:', syncError);
      }
      showRenameDialog = false;
      renameName = '';
    } catch (error: any) {
      console.error('Failed to rename pattern:', error);
      alert('Failed to rename pattern: ' + (error?.message || 'Unknown error'));
    }
  }
  
  async function confirmDelete() {
    try {
      await deleteCurrentPattern();
      // Deleting switches the current pattern, but the canvas still holds the deleted graph;
      // load the new current one, or the next autosave writes the deleted pattern over it.
      const next = get(currentPattern);
      if (next) {
        const { loadSerializedPattern } = await import('$lib/flowStore');
        await loadSerializedPattern(next);
      }
    } catch (error: any) {
      console.error('Failed to delete pattern:', error);
      alert('Failed to delete pattern: ' + (error?.message || 'Unknown error'));
    }
  }
  
  function cancelDialog() {
    showDuplicateDialog = false;
    showNewDialog = false;
    showRenameDialog = false;
    duplicateName = '';
    newName = '';
    renameName = '';
  }
</script>

<div class="pattern-actions">
  <div class="pattern-name">
    Pattern: <strong>{shownName}</strong>
  </div>
  
  <div class="buttons-container">
    <div class="actions-dropdown" bind:this={dropdownRef}>
      <button
        class="actions-button"
        onclick={() => showDropdown = !showDropdown}
        aria-expanded={showDropdown}
      >
        Actions
        <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
          <path d="M6 9L1 4h10z"/>
        </svg>
      </button>
      
      {#if showDropdown}
        <div class="dropdown-menu">
          <button onclick={handleNew}>➕ New...</button>
          <button onclick={handleDuplicate}>📋 Duplicate...</button>
          <button onclick={handleCopyLink}>{linkCopied ? '✅ Link copied!' : '🔗 Copy link'}</button>
          <button onclick={handleRename}>✏️ Rename...</button>
          <hr />
          <button onclick={handleDelete} class="delete-action">🗑️ Delete</button>
        </div>
      {/if}
    </div>
    
    <div class="add-node-dropdown" bind:this={addNodeDropdownRef}>
      <button
        class="add-node-button"
        data-tour-target="add-node"
        onclick={() => showAddNodeDropdown = !showAddNodeDropdown}
        aria-expanded={showAddNodeDropdown}
      >
        ➕ Add Node
        <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor">
          <path d="M6 9L1 4h10z"/>
        </svg>
      </button>
      
      <AddNodeModal
        open={showAddNodeDropdown}
        nodeTypes={nodeTypes}
        onSelect={handleAddNode}
        onClose={() => (showAddNodeDropdown = false)}
      />
    </div>
  </div>
</div>

<!-- New Pattern Dialog -->
{#if showNewDialog}
  <div class="dialog-overlay">
    <div class="dialog">
      <h3>Create New Pattern</h3>
      <input
        type="text"
        use:focusSelect
        bind:value={newName}
        placeholder="Enter pattern name..."
        onkeydown={(e) => e.key === 'Enter' && confirmNew()}
      />
      <div class="dialog-actions">
        <button onclick={cancelDialog}>Cancel</button>
        <button onclick={confirmNew} disabled={!newName.trim()}>Create</button>
      </div>
    </div>
  </div>
{/if}

<!-- Duplicate Pattern Dialog -->
{#if showDuplicateDialog}
  <div class="dialog-overlay">
    <div class="dialog">
      <h3>Duplicate Pattern</h3>
      <input
        type="text"
        use:focusSelect
        bind:value={duplicateName}
        placeholder="Enter new pattern name..."
        onkeydown={(e) => e.key === 'Enter' && confirmDuplicate()}
      />
      <div class="dialog-actions">
        <button onclick={cancelDialog}>Cancel</button>
        <button onclick={confirmDuplicate} disabled={!duplicateName.trim()}>Duplicate</button>
      </div>
    </div>
  </div>
{/if}

<!-- Rename Dialog -->
{#if showRenameDialog}
  <div class="dialog-overlay">
    <div class="dialog">
      <h3>Rename Pattern</h3>
      <input
        type="text"
        use:focusSelect
        bind:value={renameName}
        placeholder="Enter new name..."
        onkeydown={(e) => e.key === 'Enter' && confirmRename()}
      />
      <div class="dialog-actions">
        <button onclick={cancelDialog}>Cancel</button>
        <button onclick={confirmRename} disabled={!renameName.trim()}>Rename</button>
      </div>
    </div>
  </div>
{/if}



<style>
  .pattern-actions {
    display: flex;
    align-items: center;
    gap: 1rem;
    margin-bottom: 1rem;
    flex-wrap: wrap;
  }
  
  .pattern-name {
    font-size: 1rem;
    /* Clear of the editor header's corner buttons, which a long name reached on a phone. */
    padding: 0 3.5rem;
    overflow-wrap: anywhere;
    color: #666;
  }
  
  .pattern-name strong {
    color: #333;
  }
  
  .buttons-container {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  
  .actions-dropdown, .add-node-dropdown {
    position: relative;
  }
  
  .actions-button, .add-node-button {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    padding: 0.5rem 1rem;
    background: #f5f5f5;
    border: 1px solid #ddd;
    border-radius: 0.5rem;
    cursor: pointer;
    font-size: 0.875rem;
    transition: all 0.2s ease;
    color: #374151;
  }
  
  .actions-button:hover, .add-node-button:hover {
    background: #e5e5e5;
  }
  
  .actions-button[aria-expanded="true"], .add-node-button[aria-expanded="true"] {
    background: #e5e5e5;
  }
  
  .dropdown-menu {
    position: absolute;
    top: 100%;
    left: 0;
    background: white;
    border: 1px solid #ddd;
    border-radius: 0.5rem;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1);
    min-width: 150px;
    z-index: 1000;
  }
  
  .dropdown-menu button {
    display: block;
    width: 100%;
    padding: 0.25rem 1rem;
    text-align: left;
    background: none;
    border: none;
    cursor: pointer;
    font-size: 0.875rem;
    transition: background-color 0.2s ease;
  }
  
  .dropdown-menu button:hover {
    background: #f5f5f5;
  }
  
  .dropdown-menu button:first-child {
    border-radius: 0.5rem 0.5rem 0 0;
  }
  
  .dropdown-menu button:last-child {
    border-radius: 0 0 0.5rem 0.5rem;
  }
  
  .dropdown-menu hr {
    margin: 0;
    border: none;
    border-top: 1px solid #eee;
  }
  
  .delete-action {
    color: #dc2626;
  }
  
  .delete-action:hover {
    background: #fef2f2;
  }
  
  /* Dialog styles */
  .dialog-overlay {
    position: fixed;
    top: 0;
    left: 0;
    right: 0;
    bottom: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 2000;
  }
  
  .dialog {
    background: white;
    color: #111827; /* the app's text is white; without this the title vanished on white */
    padding: 1.5rem;
    border-radius: 0.75rem;
    box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
    max-width: 400px;
    width: 90%;
  }
  
  .dialog h3 {
    margin: 0 0 1rem 0;
    font-size: 1.25rem;
    font-weight: 600;
  }
  
  .dialog input {
    width: 100%;
    box-sizing: border-box; /* padding inside the 100%, so it can't run past the dialog */
    padding: 0.75rem;
    border: 1px solid #ddd;
    border-radius: 0.5rem;
    font-size: 1rem;
    margin-bottom: 1rem;
  }
  
  .dialog input:focus {
    outline: none;
    border-color: #3b82f6;
    box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.1);
  }
  
  .dialog-actions {
    display: flex;
    gap: 0.75rem;
    justify-content: flex-end;
  }
  
  .dialog-actions button {
    padding: 0.5rem 1rem;
    border: 1px solid #ddd;
    border-radius: 0.5rem;
    cursor: pointer;
    font-size: 0.875rem;
    transition: all 0.2s ease;
  }
  
  .dialog-actions button:first-child {
    background: white;
  }
  
  .dialog-actions button:first-child:hover {
    background: #f5f5f5;
  }
  
  .dialog-actions button:last-child {
    background: #3b82f6;
    color: white;
    border-color: #3b82f6;
  }
  
  .dialog-actions button:last-child:hover {
    background: #2563eb;
    border-color: #2563eb;
  }
  
  .dialog-actions button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
</style> 