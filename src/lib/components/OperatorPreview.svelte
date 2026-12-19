<script lang="ts">
  import { ledToScreen } from '$lib/ledDisplay';
  // Live WASM render of a single operator at its DEFAULT settings, for the Add-Node modal.
  // Generators render with no input (their canonical look); modifiers are fed the RGB venn
  // as input 1 and a white X as input 2 (single-input ops ignore input 2; Blend uses both).
  // Operators read params via getX(params, i, default), so setting NO params == defaults.
  // Transform is the exception: its real defaults are intentionally neutral for newly-created
  // nodes, while this chooser thumbnail applies a small warpy demo to advertise the effect.
  // Only animates while on-screen (IntersectionObserver) to keep many previews cheap.
  //
  // Scaling: the operator renders at a small fixed size (W x H) and is shown much bigger. The
  // browser's own CSS scaling is bilinear, which smears every pixel into its neighbours. Instead
  // we "sharp-bilinear" it: blow the frame up by a whole number with no smoothing (crisp, even
  // blocks), then let the browser smooth only the last, sub-2x step down to the canvas's real
  // device-pixel size. Pixels stay square and sharp, with just their edges anti-aliased.
  import { onMount } from 'svelte';
  import { getVennInput, getWhiteXInput } from '$lib/previewImages';
  import { NEW_NODE_PRESETS } from '$lib/nodePresets';

  // `preset` overrides the node's NEW_NODE_PRESETS entry (a saved Code node from My nodes).
  let { op, isGenerator, preset: presetOverride }: { op: string; isGenerator: boolean; preset?: Record<string, number | string> } = $props();

  // The particle sims show their own grid instead: Fluid simulates at most 32 cells a side and
  // would otherwise draw them smoothed over 96 x 72; at 32 x 24 each cell is one crisp block,
  // like on an LED matrix.
  const LED_RES = new Set(['fluid', 'sand']);
  const W = LED_RES.has(op) ? 32 : 96, H = LED_RES.has(op) ? 24 : 72, N = W * H * 3;
  let canvas: HTMLCanvasElement;

  onMount(() => {
    let raf = 0;
    let last = 0;
    let visible = false;
    let disposed = false;
    let inst = -1;
    let outPtr = 0, in1Ptr = 0, in2Ptr = 0;
    let m: any = null;
    const ctx = canvas.getContext('2d')!;
    // Frames land here at native size, then are scaled onto `canvas` (see the note at the top).
    const src = document.createElement('canvas');
    src.width = W; src.height = H;
    const srcCtx = src.getContext('2d')!;
    const big = document.createElement('canvas');
    const bigCtx = big.getContext('2d')!;
    const img = srcCtx.createImageData(W, H);

    function present() {
      const cw = canvas.width, ch = canvas.height;
      const k = Math.max(1, Math.floor(Math.min(cw / W, ch / H)));
      if (big.width !== W * k || big.height !== H * k) { big.width = W * k; big.height = H * k; }
      bigCtx.imageSmoothingEnabled = false;
      bigCtx.drawImage(src, 0, 0, W * k, H * k);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(big, 0, 0, cw, ch);
    }

    // Keep the canvas's backing store at its on-screen size in device pixels.
    const ro = new ResizeObserver(() => {
      const r = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const cw = Math.max(W, Math.round(r.width * dpr)), ch = Math.max(H, Math.round(r.height * dpr));
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw; canvas.height = ch;
        if (m) present(); // resizing clears the canvas; redraw the last frame
      }
    });
    ro.observe(canvas);

    function copyImageDataToBuffer(src: ImageData, ptr: number) {
      const heap = m.HEAPU8;
      for (let i = 0, j = ptr; i < src.data.length; i += 4, j += 3) {
        heap[j] = src.data[i];
        heap[j + 1] = src.data[i + 1];
        heap[j + 2] = src.data[i + 2];
      }
    }

    function setup() {
      m = window.getWasmModule?.();
      if (!m) return false;
      inst = m.ccall('createOperatorInstance', 'number', ['string'], [op]);
      if (inst < 0) return false;
      outPtr = m._malloc(N);
      if (!isGenerator) {
        in1Ptr = m._malloc(N);
        in2Ptr = m._malloc(N);
        copyImageDataToBuffer(getVennInput(W, H), in1Ptr);
        copyImageDataToBuffer(getWhiteXInput(W, H), in2Ptr);
      }
      // A new node's preset (nodePresets.ts), so the thumbnail shows what adding it gives.
      // Every parameter is set, not just the preset's: setting parameter i makes the engine
      // fill the ones before it with zeros, which blanked Fluid (amount 0) and Color Adjust
      // (brightness 0).
      const preset = presetOverride ?? NEW_NODE_PRESETS[op];
      if (preset) {
        const count = m.ccall('getOperatorParameterCount', 'number', ['string'], [op]);
        for (let i = 0; i < count; i++) {
          const info = JSON.parse(m.ccall('getOperatorParameterInfo', 'string', ['string', 'number'], [op, i]));
          const raw = info.name in preset ? preset[info.name] : info.default;
          if (info.type === 3) {
            const hex = String(raw ?? '#000000');
            const c = [1, 3, 5].map((k) => parseInt(hex.slice(k, k + 2), 16) || 0);
            m.ccall('setOperatorColorParameter', null, ['number', 'number', 'number', 'number', 'number'], [inst, i, ...c]);
          } else if (info.type === 5) {
            m.ccall('setOperatorStringParameter', null, ['number', 'number', 'string'], [inst, i, String(raw ?? '')]);
          } else {
            const v = Number(raw ?? 0);
            if (info.type === 0) m.ccall('setOperatorFloatParameter', null, ['number', 'number', 'number'], [inst, i, v]);
            else if (info.type === 1 || info.type === 4) m.ccall('setOperatorIntParameter', null, ['number', 'number', 'number'], [inst, i, v | 0]);
            else if (info.type === 2) m.ccall('setOperatorBoolParameter', null, ['number', 'number', 'number'], [inst, i, v ? 1 : 0]);
          }
        }
      }
      if (op === 'transform') {
        const setF = (index: number, value: number) => m.ccall(
          'setOperatorFloatParameter', null, ['number', 'number', 'number'], [inst, index, value]
        );
        const setI = (index: number, value: number) => m.ccall(
          'setOperatorIntParameter', null, ['number', 'number', 'number'], [inst, index, value]
        );
        // Scale, move, rotate, wrap, smooth, pivot, shear and perspective: recognizable but
        // still readable at thumbnail size. These values affect only the chooser preview.
        setF(0, 0.82); setF(1, 1.18); setI(2, 0);
        setF(3, 12); setF(4, -7); setF(5, 22);
        setI(6, 1); setI(7, 1);
        setF(8, 42); setF(9, 56);
        setF(10, 28); setF(11, -10);
        setF(12, 0.48); setF(13, -0.22);
      }
      return true;
    }

    function frame(now: number) {
      raf = 0;
      if (disposed || !visible) return;
      if (now - last >= 45) { // ~22 fps
        last = now;
        const ts = Math.floor(now) % 1000000;
        m.ccall('renderOperator', null,
          ['number', 'number', 'number', 'number', 'number', 'number', 'number', 'number'],
          [inst, in1Ptr, in2Ptr, outPtr, W, H, ts, 16]);
        const heap = m.HEAPU8;
        for (let i = 0, j = outPtr; i < img.data.length; i += 4, j += 3) {
          img.data[i] = heap[j];
          img.data[i + 1] = heap[j + 1];
          img.data[i + 2] = heap[j + 2];
          img.data[i + 3] = 255;
        }
        srcCtx.putImageData(ledToScreen(img), 0, 0); // LED values → screen (display only)
        present();
      }
      raf = requestAnimationFrame(frame);
    }

    function start() {
      if (disposed || raf) return;
      if (!m && !setup()) {
        // WASM not ready yet — retry once it loads.
        window.addEventListener('wasmReady', () => { if (!disposed && visible) start(); }, { once: true });
        return;
      }
      raf = requestAnimationFrame(frame);
    }

    const io = new IntersectionObserver((entries) => {
      visible = entries[0].isIntersecting;
      if (visible) start();
      else if (raf) { cancelAnimationFrame(raf); raf = 0; }
    }, { rootMargin: '100px' });
    io.observe(canvas);

    return () => {
      disposed = true;
      io.disconnect();
      ro.disconnect();
      if (raf) cancelAnimationFrame(raf);
      if (m && inst >= 0) {
        m.ccall('destroyOperatorInstance', null, ['number'], [inst]);
        if (outPtr) m._free(outPtr);
        if (in1Ptr) m._free(in1Ptr);
        if (in2Ptr) m._free(in2Ptr);
      }
    };
  });
</script>

<canvas bind:this={canvas} width={96} height={72} class="op-preview"></canvas>

<style>
  .op-preview {
    width: 100%;
    aspect-ratio: 96 / 72;
    height: auto;
    display: block;
    background: #000;
    border-radius: 6px;
  }
</style>
