<script lang="ts">
  // Full-screen editor for a Code node's ChromaScript program. Edits are compiled on every
  // keystroke (the compiler runs in the app; the device only ever gets bytecode): errors are
  // underlined as you type, the preview runs the latest program that compiled, and Apply puts
  // it on the node (and so on the devices). Reference, examples and the compiled bytecode are
  // one tap away.
  import { onMount, onDestroy } from 'svelte';
  import { get } from 'svelte/store';
  import { EditorView, keymap } from '@codemirror/view';
  import { EditorState, Prec } from '@codemirror/state';
  import { basicSetup } from 'codemirror';
  import { indentWithTab } from '@codemirror/commands';
  import { startCompletion } from '@codemirror/autocomplete';
  import { nodeParameters, setNodeParameter, dropUnreadInputEdges, applyScriptInteractive, flowNodes, flowEdges, nodeOutputs } from '$lib/flowStore';
  import { renderConfig } from '$lib/renderConfig';
  import { getModulator, clearModulator } from '$lib/stores/modulatorStore';
  import { compileScript, type CompileResult, type ScriptParam } from '$lib/script/index';
  import { BUILTINS, CATEGORIES, signature, type BuiltinDoc } from '$lib/script/builtins';
  import { EXAMPLES, STARTER } from '$lib/script/examples';
  import { remapSlotValues, displaySlotValue, scriptNodeValues, scriptParams, rewriteParamDefault, rewriteParamInteractive, formatSliderValue, rewriteScriptName } from '$lib/script/nodeParams';
  import { myNodes, loadMyNodes, saveMyNode } from '$lib/stores/myNodesStore';
  import { disassemble, fromBase64 } from '$lib/script/codegen';
  import { chromaExtensions, chromaTheme, callAt, callHintHtml, docAt } from '$lib/script/editorSupport';
  import { ledToScreen } from '$lib/ledDisplay';

  let { nodeId, onClose }: { nodeId: string; onClose: () => void } = $props();

  // ── Source & compile ──────────────────────────────────────────────────────
  const nodeMap = () => get(nodeParameters).get(nodeId);
  // The code is the node's state: open it with the node's current values written in as the
  // params' defaults (normally already so; the popup and Interact page keep them in step).
  const appliedSrc = (() => {
    const nodeSrc = String(nodeMap()?.get('src') ?? '');
    let baked = nodeSrc;
    for (const p of scriptParams(nodeSrc)) {
      const v = nodeMap()?.get(p.slot);
      if (v !== undefined) baked = rewriteParamDefault(baked, p.slot, v);
    }
    if (baked !== nodeSrc) setNodeParameter(nodeId, 'src', baked);
    return baked;
  })();
  const fromDevice = !appliedSrc && !!nodeMap()?.get('code');
  let src = $state(appliedSrc || (fromDevice ? '// This program came from a device without its source (saved before devices kept it, or too big).\n// Write a new one (or pick an example) to replace it.\n' : STARTER));
  let result: CompileResult = $derived(compileScript(src));
  // The program the preview runs: the latest one that compiled.
  let good = $state<CompileResult | null>(null);
  let goodSrc = $state('');
  $effect(() => { if (result.ok) { good = result; goodSrc = src; } });
  let dirty = $derived(src !== appliedSrc);
  let errors = $derived(result.diagnostics.filter((d) => d.severity === 'error'));
  let warnings = $derived(result.diagnostics.filter((d) => d.severity !== 'error'));

  // Slot values the preview runs with: the defaults written in the program.
  let trial: Record<string, any> = $derived(goodSrc ? remapSlotValues('', goodSrc, () => undefined) : {});
  // The param controls work on the code itself (only while it compiles).
  let controlParams = $derived(result.ok ? result.params : (good?.params ?? []));

  // ── CodeMirror ────────────────────────────────────────────────────────────
  let host: HTMLDivElement;
  // Not reactive on purpose: CodeMirror owns its state; the template reads `src` instead.
  let view: EditorView | null = null;
  let hint = $state('');
  let showRef = $state(false);
  let showCode = $state(false);
  let refQuery = $state('');
  let refCategory = $state('');
  let confirmClose = $state(false);
  let wide = $state(true);

  function updateHint(state: EditorState) {
    const pos = state.selection.main.head;
    const call = callAt(state, pos);
    if (call) { hint = callHintHtml(call); return; }
    const d = docAt(state, pos, (good ?? result).symbols);
    hint = d ? d.html.replace(/<pre>[\s\S]*?<\/pre>/, '') : '';
  }

  onMount(() => {
    const mq = window.matchMedia('(min-width: 900px)');
    wide = mq.matches; showRef = mq.matches;
    const onMq = () => { wide = mq.matches; };
    mq.addEventListener('change', onMq);

    view = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: src,
        extensions: [
          basicSetup,
          keymap.of([indentWithTab]),
          Prec.highest(keymap.of([
            { key: 'Mod-s', preventDefault: true, run: () => { apply(); return true; } },
            { key: 'Mod-Enter', preventDefault: true, run: () => { apply(); return true; } },
          ])),
          EditorState.tabSize.of(2),
          chromaExtensions(() => (good ?? result).symbols),
          chromaTheme,
          EditorView.lineWrapping,
          EditorView.updateListener.of((u) => {
            if (u.docChanged) src = u.state.doc.toString();
            if (u.docChanged || u.selectionSet) updateHint(u.state);
          }),
        ],
      }),
    });
    if (!fromDevice) view.focus();
    startPreview();
    return () => mq.removeEventListener('change', onMq);
  });
  onDestroy(() => { view?.destroy(); stopPreview(); });

  function setDoc(text: string) {
    if (!view) { src = text; return; }
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, selection: { anchor: 0 } });
    view.focus();
  }
  /** Replace the document with `text`, as the smallest edit (keeps the cursor and scroll). */
  function patchDoc(text: string) {
    if (!view) { src = text; return; }
    const cur = view.state.doc.toString();
    if (cur === text) return;
    let a = 0;
    while (a < cur.length && a < text.length && cur[a] === text[a]) a++;
    let b = 0;
    while (b < cur.length - a && b < text.length - a && cur[cur.length - 1 - b] === text[text.length - 1 - b]) b++;
    view.dispatch({ changes: { from: a, to: cur.length - b, insert: text.slice(a, text.length - b) } });
  }
  const setDefault = (slot: string, v: any) => { if (result.ok) patchDoc(rewriteParamDefault(src, slot, v)); };
  // ── Name & My nodes ───────────────────────────────────────────────────────
  // The name is the code's `name "…"` line; the field edits that line. While typing, the field
  // keeps what was typed (the code trims it); otherwise it follows the code.
  let nameDraft = $state('');
  let nameFocused = $state(false);
  let codeName = $derived(result.ok ? result.name : (good?.name ?? result.name));
  $effect(() => { if (!nameFocused) nameDraft = codeName ?? ''; });
  function onNameInput(v: string) { nameDraft = v; patchDoc(rewriteScriptName(src, v)); }
  void loadMyNodes();
  let saved = $derived($myNodes.find((n) => codeName && n.name.toLowerCase() === codeName.toLowerCase()));
  let saveState = $derived(!codeName ? 'unnamed' : !saved ? 'new' : saved.src === src ? 'saved' : 'changed');
  let saveNote = $state('');
  async function saveToMyNodes() {
    const r = await saveMyNode(src);
    saveNote = r.ok ? (r.created ? `Saved to My nodes as “${r.node.name}”` : `Updated “${r.node.name}” in My nodes`) : r.reason;
    setTimeout(() => { saveNote = ''; }, 3000);
  }

  const toggleInteractive = (p: ScriptParam) => { if (result.ok) patchDoc(rewriteParamInteractive(src, p.slot, !p.interactive)); };

  function insert(text: string) {
    if (!view) return;
    const r = view.state.selection.main;
    view.dispatch({ changes: { from: r.from, to: r.to, insert: text }, selection: { anchor: r.from + text.length } });
    view.focus();
  }
  function goTo(pos: number) {
    if (!view) return;
    const p = Math.min(pos, view.state.doc.length);
    view.dispatch({ selection: { anchor: p }, scrollIntoView: true });
    view.focus();
  }

  // ── Apply / close ─────────────────────────────────────────────────────────
  function apply() {
    if (!result.ok) { if (errors[0]) goTo(errors[0].from); return; }
    const before = new Map(compileScript(appliedSrc).params.map((p) => [p.slot, p]));
    const after = new Map(result.params.map((p) => [p.slot, p]));
    // The program's defaults are the node's values (src first, so the slots then match it).
    for (const [k, v] of Object.entries(scriptNodeValues(src))) setNodeParameter(nodeId, k, v);
    dropUnreadInputEdges(nodeId); // inputs the new code no longer reads disappear
    // Automation on a slot follows the param's name: if the slot now holds a different param
    // (or none), drop it rather than drive the wrong control.
    for (let i = 1; i <= 12; i++) {
      const slot = i <= 8 ? `p${i}` : `c${i - 8}`;
      const a = before.get(slot), b = after.get(slot);
      if (a && b && a.name === b.name && a.kind === b.kind) continue;
      if (getModulator(nodeId, slot)) clearModulator(nodeId, slot);
    }
    applyScriptInteractive(nodeId); // Interact page: every param not marked `private`
    onClose();
  }
  function close() {
    if (dirty && !confirmClose) { confirmClose = true; setTimeout(() => (confirmClose = false), 3000); return; }
    onClose();
  }
  function loadExample(e: Event) {
    const sel = e.currentTarget as HTMLSelectElement;
    const ex = EXAMPLES.find((x) => x.name === sel.value);
    sel.value = '';
    if (ex) setDoc(ex.code);
  }

  // ── Preview ───────────────────────────────────────────────────────────────
  let canvas: HTMLCanvasElement;
  let raf = 0;
  let status = $state(0);
  let fps = $state(0);
  let msPerFrame = $state(0);
  const ST_BUDGET = 2, ST_BAD = 1;

  function startPreview() {
    const m: any = (window as any).getWasmModule?.();
    if (!m) { raf = requestAnimationFrame(startPreview); return; }
    const inst: number = m.ccall('createOperatorInstance', 'number', ['string'], ['script']);
    if (inst < 0) return;
    let W = 0, H = 0, out = 0, in1 = 0, in2 = 0, loadedCode = '', img: ImageData | null = null;
    const t0 = performance.now();
    let last = t0, frames = 0, fpsAt = t0, cost = 0;
    const ctx = canvas.getContext('2d')!;
    const off = document.createElement('canvas');
    const offCtx = off.getContext('2d')!;
    const inputOf = (handle: string) => {
      const e = get(flowEdges).find((x) => x.target === nodeId && (x.targetHandle === handle || (handle === 'input-1' && x.targetHandle === 'input')));
      return e ? get(nodeOutputs).get(e.source) ?? null : null;
    };
    const fill = (ptr: number, data: ImageData | null) => {
      const heap: Uint8Array = m.HEAPU8;
      if (!data || data.width !== W || data.height !== H) { heap.fill(0, ptr, ptr + W * H * 3); return; }
      const d = data.data;
      for (let i = 0, j = ptr; i < d.length; i += 4, j += 3) { heap[j] = d[i]; heap[j + 1] = d[i + 1]; heap[j + 2] = d[i + 2]; }
    };
    const frame = () => {
      raf = requestAnimationFrame(frame);
      const cfg = get(renderConfig);
      if (cfg.width !== W || cfg.height !== H) {
        for (const p of [out, in1, in2]) if (p) m._free(p);
        W = cfg.width; H = cfg.height;
        out = m._malloc(W * H * 3); in1 = m._malloc(W * H * 3); in2 = m._malloc(W * H * 3);
        off.width = W; off.height = H; img = offCtx.createImageData(W, H);
      }
      const g = good;
      if (!g) { status = 0; ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
      if (g.code !== loadedCode) { m.ccall('setOperatorStringParameter', null, ['number', 'number', 'string'], [inst, 0, g.code]); loadedCode = g.code; }
      for (let i = 1; i <= 8; i++) m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [inst, 1 + i, Number(trial[`p${i}`] ?? 0)]);
      for (let i = 1; i <= 4; i++) {
        const hex = String(trial[`c${i}`] ?? '#ffffff');
        const c = [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16) || 0);
        m.ccall('setOperatorColorParameter', null, ['number', 'number', 'number', 'number', 'number'], [inst, 9 + i, ...c]);
      }
      fill(in1, inputOf('input-1'));
      fill(in2, inputOf('input-2'));
      const now = performance.now();
      const c0 = performance.now();
      m.ccall('renderOperator', null, ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'],
        [inst, in1, in2, out, W, H, Math.floor(now - t0), Math.max(1, Math.round(now - last))]);
      cost += performance.now() - c0;
      last = now;
      status = m.ccall('getOperatorStatus', 'number', ['number'], [inst]);
      const heap: Uint8Array = m.HEAPU8;
      const d = img!.data;
      for (let i = 0, j = out; i < d.length; i += 4, j += 3) { d[i] = heap[j]; d[i + 1] = heap[j + 1]; d[i + 2] = heap[j + 2]; d[i + 3] = 255; }
      offCtx.putImageData(ledToScreen(img!), 0, 0);
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(1, Math.round(r.width * dpr)), ch = Math.max(1, Math.round(r.height * dpr));
      if (canvas.width !== cw || canvas.height !== ch) { canvas.width = cw; canvas.height = ch; }
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, ch);
      const k = Math.min(cw / W, ch / H);
      ctx.imageSmoothingEnabled = W * H > 4096 && k < 6;
      ctx.drawImage(off, (cw - W * k) / 2, (ch - H * k) / 2, W * k, H * k);
      frames++;
      if (now - fpsAt > 1000) { fps = Math.round((frames * 1000) / (now - fpsAt)); msPerFrame = cost / frames; frames = 0; cost = 0; fpsAt = now; }
    };
    raf = requestAnimationFrame(frame);
    stopPreview = () => {
      cancelAnimationFrame(raf);
      for (const p of [out, in1, in2]) if (p) m._free(p);
      m.ccall('destroyOperatorInstance', null, ['number'], [inst]);
      stopPreview = () => cancelAnimationFrame(raf);
    };
  }
  let stopPreview = () => cancelAnimationFrame(raf);

  // ── Reference ─────────────────────────────────────────────────────────────
  let refList = $derived.by(() => {
    const q = refQuery.trim().toLowerCase();
    return BUILTINS.filter((b) => (!refCategory || b.category === refCategory)
      && (!q || b.name.toLowerCase().includes(q) || b.doc.toLowerCase().includes(q)));
  });
  let refGroups = $derived(CATEGORIES.map((c) => ({ c, items: refList.filter((b) => b.category === c) })).filter((g) => g.items.length));
  function insertBuiltin(b: BuiltinDoc) {
    if (b.kind === 'keyword') { insert(b.example ? b.example + '\n' : b.name + ' '); return; }
    const min = b.minArgs ?? (b.args ?? []).filter((a) => a.def === undefined).length;
    const text = b.args ? `${b.kind === 'method' ? '.' : ''}${b.name}(${(b.args ?? []).slice(0, min).map((a) => a.name).join(', ')})` : b.name;
    insert(text);
  }

  // Bytecode listing.
  let listing = $derived(showCode && good?.code ? disassemble(fromBase64(good.code)) : '');

  const lineOf = (pos: number) => src.slice(0, pos).split('\n').length;
  const KEYS = ['{', '}', '(', ')', '.', ',', '=', '+', '-', '*', '/', '<', '>', '"', '#'];
  const kindLabel = (p: ScriptParam) => (p.kind === 'slider' ? `${p.lo}..${p.hi}` : p.kind);
</script>

<svelte:window onkeydown={(e) => { if (e.key === 'Escape' && !document.querySelector('.cm-tooltip-autocomplete')) { e.preventDefault(); close(); } }} />

<div class="ce-overlay" role="dialog" aria-label="Code editor">
  <header class="ce-header">
    <div class="ce-title">
      <span class="ce-badge">{'</>'}</span>
      <input class="ce-name" placeholder="Name this node" maxlength="40" aria-label="Node name"
        value={nameDraft} oninput={(e) => onNameInput(e.currentTarget.value)}
        onfocus={() => { nameFocused = true; }} onblur={() => { nameFocused = false; }} />
      {#if errors.length}
        <button class="ce-pill err" onclick={() => goTo(errors[0].from)}>✕ {errors.length} error{errors.length > 1 ? 's' : ''}</button>
      {:else if warnings.length}
        <button class="ce-pill warn" onclick={() => goTo(warnings[0].from)}>⚠ {warnings.length}</button>
      {:else}
        <span class="ce-pill ok">✓ compiles</span>
      {/if}
    </div>
    <div class="ce-actions">
      <select class="ce-select" onchange={loadExample} aria-label="Load an example">
        <option value="">Examples…</option>
        {#each EXAMPLES as ex (ex.name)}<option value={ex.name}>{ex.name}</option>{/each}
      </select>
      <button class="ce-btn" disabled={!result.ok || saveState === 'unnamed' || saveState === 'saved'} onclick={saveToMyNodes}
        title={saveState === 'unnamed' ? 'Name the node to save it to My nodes (in Add Node)' : 'Save to My nodes, in Add Node and on your other devices when signed in'}>
        {saveState === 'saved' ? 'In My nodes ✓' : saveState === 'changed' ? 'Update My node' : 'Save to My nodes'}
      </button>
      <button class="ce-btn" class:on={showRef} onclick={() => { showRef = !showRef; if (showRef) showCode = false; }}>Reference</button>
      <button class="ce-btn" class:on={showCode} onclick={() => { showCode = !showCode; if (showCode) showRef = false; }}>Bytecode</button>
      <button class="ce-btn" onclick={close}>{confirmClose ? 'Discard?' : 'Close'}</button>
      <button class="ce-btn primary" disabled={!result.ok || !dirty} onclick={apply} title="Apply to the node (Ctrl/⌘+S)">Apply</button>
    </div>
  </header>

  {#if saveNote}<div class="ce-toast" role="status">{saveNote}</div>{/if}
  <div class="ce-body">
    <div class="ce-main">
      <div class="ce-top">
        <div class="ce-preview">
          <canvas bind:this={canvas}></canvas>
          <div class="ce-preview-info">
            {#if good?.stats}
              <span title="Size of the compiled program sent to the device">{good.stats.bytes} B</span>
              <span title="Instructions run for every pixel (fewer is faster on the device)">{good.stats.instructions.pixel} ops/pixel</span>
              <span title="Preview cost per frame in the browser">{msPerFrame.toFixed(1)} ms</span>
            {/if}
            {#if status & ST_BUDGET}<span class="warn" title="A loop ran past the step budget and was stopped">⚠ step budget hit</span>{/if}
            {#if status & ST_BAD}<span class="err">⚠ bad code</span>{/if}
            {#if !result.ok && good}<span class="muted">showing the last version that compiled</span>{/if}
          </div>
        </div>
        {#if controlParams.length}
          <div class="ce-controls" class:ce-stale={!result.ok}>
            {#each controlParams as p (p.slot)}
              <div class="ce-control">
                <button class="ce-hand" class:on={p.interactive} disabled={!result.ok} onclick={() => toggleInteractive(p)}
                  title={p.interactive ? 'On the Interact page. Tap to mark it private' : 'Private: not on the Interact page. Tap to show it there'}>✋</button>
                <span class="ce-control-name" title={`${p.name} (${kindLabel(p)})`}>{p.label}</span>
                {#if p.kind === 'slider'}
                  <input type="range" min="0" max="1" step="0.001" value={Number(p.stored)} disabled={!result.ok}
                    oninput={(e) => setDefault(p.slot, parseFloat(e.currentTarget.value))} />
                  <span class="ce-control-val">{formatSliderValue(displaySlotValue({ scaled: { lo: p.lo!, hi: p.hi! } }, Number(p.stored)), p.lo!, p.hi!)}</span>
                {:else if p.kind === 'toggle'}
                  <input type="checkbox" checked={Number(p.stored) !== 0} disabled={!result.ok}
                    onchange={(e) => setDefault(p.slot, e.currentTarget.checked ? 1 : 0)} />
                {:else if p.kind === 'choice'}
                  <select value={String(p.stored)} disabled={!result.ok} onchange={(e) => setDefault(p.slot, parseInt(e.currentTarget.value, 10))}>
                    {#each p.options ?? [] as o, i}<option value={String(i)}>{o}</option>{/each}
                  </select>
                {:else}
                  <input type="color" value={String(p.stored)} disabled={!result.ok} oninput={(e) => setDefault(p.slot, e.currentTarget.value)} />
                {/if}
              </div>
            {/each}
          </div>
        {/if}
      </div>

      <div class="ce-editor" bind:this={host}></div>

      <div class="ce-hint">{#if hint}{@html hint}{:else}<span class="muted">{wide ? 'Ctrl+Space for suggestions · put the cursor on a name for its help · Ctrl/⌘+S applies' : '⋯ for suggestions · tap a name for its help'}</span>{/if}</div>

      {#if result.diagnostics.length}
        <ul class="ce-problems">
          {#each result.diagnostics.slice(0, 6) as d}
            <li class={d.severity}>
              <button onclick={() => goTo(d.from)}>
                <span class="ln">{lineOf(d.from)}</span>
                {d.message}
              </button>
            </li>
          {/each}
        </ul>
      {/if}

      {#if !wide}
        <div class="ce-keys">
          <button onmousedown={(e) => e.preventDefault()} onclick={() => view && startCompletion(view)}>⋯</button>
          {#each KEYS as k}<button onmousedown={(e) => e.preventDefault()} onclick={() => insert(k)}>{k}</button>{/each}
        </div>
      {/if}
    </div>

    {#if showRef}
      <aside class="ce-side">
        <div class="ce-ref-search">
          <input type="search" placeholder="Search functions…" bind:value={refQuery} />
          <select bind:value={refCategory} aria-label="Category">
            <option value="">All</option>
            {#each CATEGORIES as c}<option value={c}>{c}</option>{/each}
          </select>
        </div>
        <div class="ce-ref-list">
          {#each refGroups as g (g.c)}
            <h4>{g.c}</h4>
            {#each g.items as b (b.kind + b.name)}
              <div class="ce-ref-item">
                <div class="ce-ref-sig">
                  <code>{signature(b)}</code>
                  <button class="ce-ins" onclick={() => insertBuiltin(b)} title="Insert at the cursor">insert</button>
                </div>
                <p>{b.doc}</p>
                {#if b.example}<pre>{b.example}</pre>{/if}
              </div>
            {/each}
          {/each}
          {#if !refGroups.length}<p class="muted">Nothing matches “{refQuery}”.</p>{/if}
        </div>
      </aside>
    {/if}

    {#if showCode}
      <aside class="ce-side">
        {#if good?.stats}
          <div class="ce-stats">
            <div><b>{good.stats.bytes}</b> bytes</div>
            <div><b>{good.stats.registers}</b> registers</div>
            <div><b>{good.stats.constants}</b> constants</div>
            <div>ops: init <b>{good.stats.instructions.init}</b> · frame <b>{good.stats.instructions.frame}</b> · prep <b>{good.stats.instructions.prep}</b> · pixel <b>{good.stats.instructions.pixel}</b></div>
          </div>
          <p class="muted small">What the device runs. <i>prep</i> is worked out once per frame (everything that's the same for every pixel); <i>pixel</i> runs for each LED.</p>
          <pre class="ce-listing">{listing}</pre>
        {:else}
          <p class="muted">Nothing compiled yet.</p>
        {/if}
      </aside>
    {/if}
  </div>
</div>

<style>
  .ce-overlay {
    position: fixed; inset: 0; z-index: 4000; background: #0b0d11; color: #e6edf3;
    display: flex; flex-direction: column;
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);
  }
  .ce-header {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
    padding: 8px 12px; border-bottom: 1px solid #1f2530; background: #12151b;
  }
  .ce-title { display: flex; align-items: center; gap: 8px; font-weight: 600; }
  .ce-name {
    background: transparent; color: #e6edf3; border: 1px solid transparent; border-radius: 6px;
    font: inherit; font-weight: 600; padding: 3px 6px; width: 12em; min-width: 6em;
  }
  .ce-name:hover, .ce-name:focus { border-color: #2c3340; background: #0f1218; outline: none; }
  .ce-name::placeholder { color: #6b7585; font-weight: 500; }
  .ce-toast {
    position: absolute; top: 56px; left: 50%; transform: translateX(-50%); z-index: 5;
    background: #1b2a1f; color: #9ee6b3; border: 1px solid #2f5a3b; border-radius: 8px; padding: 6px 12px; font-size: 13px;
  }
  .ce-badge { font-family: ui-monospace, monospace; color: #89ddff; }
  .ce-pill { font-size: 12px; padding: 2px 8px; border-radius: 999px; border: none; font-weight: 600; }
  .ce-pill.ok { background: rgba(80, 200, 120, 0.15); color: #7ee2a0; }
  .ce-pill.err { background: rgba(255, 90, 90, 0.18); color: #ff8b8b; cursor: pointer; }
  .ce-pill.warn { background: rgba(255, 200, 80, 0.18); color: #ffd27a; cursor: pointer; }
  .ce-actions { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; }
  .ce-btn, .ce-select {
    background: #1b2029; color: #d7dde6; border: 1px solid #2c3340; border-radius: 7px;
    padding: 6px 10px; font-size: 13px; cursor: pointer;
  }
  .ce-btn.on { border-color: #4a9eff; color: #cfe4ff; }
  .ce-btn.primary { background: #2f6fd6; border-color: #2f6fd6; color: #fff; font-weight: 600; }
  .ce-btn:disabled { opacity: 0.45; cursor: default; }
  .ce-body { flex: 1; min-height: 0; display: flex; position: relative; }
  .ce-main { flex: 1; min-width: 0; display: flex; flex-direction: column; }
  .ce-top { display: flex; gap: 10px; padding: 8px 10px; border-bottom: 1px solid #1f2530; flex-wrap: wrap; }
  .ce-preview { flex: 1 1 260px; min-width: 200px; display: flex; flex-direction: column; gap: 4px; }
  .ce-preview canvas { width: 100%; height: clamp(90px, 22vh, 220px); background: #000; border-radius: 6px; display: block; }
  .ce-preview-info { display: flex; gap: 10px; flex-wrap: wrap; font-size: 11px; color: #8b95a5; }
  .ce-preview-info .warn { color: #ffd27a; }
  .ce-preview-info .err { color: #ff8b8b; }
  .ce-controls { flex: 1 1 220px; max-height: clamp(90px, 24vh, 240px); overflow: auto; display: flex; flex-direction: column; gap: 4px; }
  .ce-control { display: grid; grid-template-columns: auto minmax(60px, 30%) 1fr auto; align-items: center; gap: 6px; font-size: 12px; }
  .ce-hand { background: none; border: 1px solid #2a3140; border-radius: 4px; padding: 0 3px; font-size: 12px; line-height: 18px; opacity: 0.35; filter: grayscale(1); cursor: pointer; }
  .ce-hand.on { opacity: 1; filter: none; border-color: #3b82f6; }
  .ce-stale { opacity: 0.6; }
  .ce-control-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #b8c1cd; }
  .ce-control-val { font-family: ui-monospace, monospace; color: #8b95a5; min-width: 3.5em; text-align: right; }
  .ce-control select, .ce-control input[type='color'] { grid-column: 3 / 5; }
  .ce-editor { flex: 1; min-height: 120px; overflow: hidden; }
  .ce-editor :global(.cm-editor) { height: 100%; }
  .ce-editor :global(.cm-editor.cm-focused) { outline: none; }
  .ce-hint {
    min-height: 1.6em; padding: 5px 12px; font-size: 12.5px; border-top: 1px solid #1f2530; background: #10131a;
    color: #c4ccd8; overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
  }
  .ce-hint :global(code) { color: #89ddff; }
  .ce-hint :global(b) { color: #ffcb6b; }
  .ce-hint :global(.cs-doc), .ce-hint :global(.cs-doc p), .ce-hint :global(.cs-sig) { display: inline; margin: 0; }
  .ce-hint :global(.cs-doc ul) { display: none; }
  /* The tooltip's doc HTML flattened onto one line: keep its parts apart, the same
     "sig — doc" shape as the call hints (not "paramDeclares…" / `param"Rings"`). */
  .ce-hint :global(.cs-ret) { color: #6b7a8f; }
  .ce-hint :global(.cs-sig + p::before) { content: ' — '; color: #6b7a8f; }
  .ce-problems { list-style: none; margin: 0; padding: 4px 6px; max-height: 20vh; overflow: auto; background: #10131a; border-top: 1px solid #1f2530; }
  .ce-problems button { all: unset; cursor: pointer; display: block; width: 100%; font-size: 12.5px; padding: 2px 6px; border-radius: 4px; }
  .ce-problems button:hover { background: rgba(255, 255, 255, 0.05); }
  .ce-problems li.error button { color: #ff9a9a; }
  .ce-problems li.warning button, .ce-problems li.info button { color: #ffd27a; }
  .ce-problems .ln { display: inline-block; min-width: 2.2em; color: #6b7a8f; font-family: ui-monospace, monospace; }
  .ce-keys { display: flex; gap: 4px; padding: 6px; overflow-x: auto; background: #12151b; border-top: 1px solid #1f2530; }
  .ce-keys button {
    flex: 0 0 auto; min-width: 36px; height: 36px; border-radius: 6px; border: 1px solid #2c3340;
    background: #1b2029; color: #e6edf3; font-family: ui-monospace, monospace; font-size: 16px;
  }
  .ce-side {
    width: min(420px, 45vw); border-left: 1px solid #1f2530; background: #10131a;
    display: flex; flex-direction: column; min-height: 0;
  }
  @media (max-width: 899px) {
    /* Phones: preview and controls side by side and short, so the code gets the room. */
    .ce-header { padding: 6px 8px; gap: 6px; }
    .ce-btn, .ce-select { padding: 5px 8px; font-size: 12px; }
    .ce-select { max-width: 7.5em; }
    .ce-top { flex-wrap: nowrap; padding: 6px 8px; gap: 8px; }
    .ce-preview { flex: 0 0 42%; min-width: 0; }
    .ce-preview canvas { height: 15vh; }
    .ce-controls { flex: 1 1 auto; min-width: 0; max-height: calc(15vh + 22px); }
    .ce-control { grid-template-columns: auto 1fr auto; }
    .ce-control input[type='range'] { grid-column: 1 / 4; grid-row: 2; }
    .ce-control select, .ce-control input[type='color'] { grid-column: 1 / 4; }
    .ce-preview-info span:nth-child(3) { display: none; }
    .ce-editor :global(.cm-editor) { font-size: 13px; }
  }
  @media (max-width: 899px) {
    .ce-side { position: absolute; top: 0; right: 0; bottom: 0; width: min(92vw, 420px); z-index: 2; box-shadow: -10px 0 30px rgba(0, 0, 0, 0.6); }
  }
  .ce-ref-search { display: flex; gap: 6px; padding: 8px; border-bottom: 1px solid #1f2530; }
  .ce-ref-search input, .ce-ref-search select {
    background: #1b2029; color: #e6edf3; border: 1px solid #2c3340; border-radius: 6px; padding: 6px 8px; font-size: 13px;
  }
  .ce-ref-search input { flex: 1; min-width: 0; }
  .ce-ref-list { overflow: auto; padding: 0 10px 20px; }
  .ce-ref-list h4 { margin: 14px 0 6px; font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #6b7a8f; }
  .ce-ref-item { padding: 6px 0; border-bottom: 1px solid #1a1f28; }
  .ce-ref-sig { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .ce-ref-sig code { color: #89ddff; font-size: 12.5px; word-break: break-word; }
  .ce-ins { background: none; border: 1px solid #2c3340; color: #9aa4b2; border-radius: 5px; font-size: 11px; padding: 1px 6px; cursor: pointer; flex: 0 0 auto; }
  .ce-ref-item p { margin: 3px 0; font-size: 12.5px; color: #c4ccd8; line-height: 1.4; }
  .ce-ref-item pre, .ce-listing {
    margin: 4px 0 0; padding: 6px 8px; background: #0b0d11; border-radius: 6px; font-size: 11.5px;
    white-space: pre-wrap; color: #c3d0e0; font-family: ui-monospace, monospace;
  }
  .ce-listing { margin: 0 10px 20px; overflow: auto; white-space: pre; flex: 1; }
  .ce-stats { padding: 10px; font-size: 12.5px; display: flex; flex-direction: column; gap: 2px; color: #c4ccd8; }
  .muted { color: #6b7a8f; }
  .small { font-size: 11.5px; padding: 0 10px; margin: 0 0 6px; }
</style>
