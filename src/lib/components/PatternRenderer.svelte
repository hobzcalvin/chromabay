<script lang="ts">
  import { screenScratch } from '$lib/ledDisplay';
  import { onMount, onDestroy } from 'svelte';
  import { flowNodes, flowEdges, nodeOutputs } from '$lib/flowStore';
  import PatternNode from '$lib/PatternNode.svelte';
  import { SvelteFlow } from '@xyflow/svelte';
  import '@xyflow/svelte/dist/style.css';
  import { setFullscreenDimensions, setRenderDimensions, resetToDefaultDimensions } from '$lib/renderConfig';
  import { litCells, shapeSize, type StripShape } from '$lib/stores/deviceLayoutStore';

  export let width: number = 100;
  export let height: number = 100;
  export let fullscreen: boolean = false;
  // Fullscreen only: show the pattern the way a device does — one square per LED, for each of
  // its strips (stacked top to bottom), instead of stretched across the screen.
  export let shapes: StripShape[] | null = null;
  // Fullscreen + shapes: screen space (px) kept clear above and below the drawing.
  export let insetTop: number = 0;
  export let insetBottom: number = 0;

  // Map node type for SvelteFlow
  const nodeTypes = { pattern: PatternNode };

  let canvasElement: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D | null = null;
  let animationFrame: number | null = null;

  // Offscreen canvas for scaling the output
  const toScreen = screenScratch();
  const offscreen = document.createElement('canvas');
  const offCtx = offscreen.getContext('2d');

  // Find the output node id reactively
  $: outputNodeId = $flowNodes.find(n => n.data.type === 'output')?.id ?? '';

  // Device layout: every strip of a device renders the same pattern over the same normalized
  // space (firmware renders each strip at its own size), so they share one "universe" grid — the
  // largest strip's width × the tallest's height. Each LED lands in the universe cell under its
  // own cell's centre; LEDs from several strips in one spot simply show that spot. Each LED is
  // drawn as a square, all the same size: as big as fits without two of them overlapping (the
  // closest pair's spacing), so a sparse layout has no empty space between its nearest LEDs.
  // Centred, and turned 90° when that makes it bigger on this screen.
  type Led = { src: number; x0: number; y0: number; x1: number; y1: number }; // src: universe cell
  type Universe = { uw: number; uh: number; leds: Led[] };
  let universe: Universe | null = null;

  function placeShapes() {
    universe = null;
    const dev = deviceRenderSize();
    if (!dev || !canvasElement) return;
    const { width: uw, height: uh } = dev;
    const lit = new Uint8Array(uw * uh);
    for (const s of shapes!) {
      const { width: w, height: h } = shapeSize(s);
      if (!w || !h) continue;
      const cells = litCells(s);
      for (let y = 0; y < h; y++) {
        const uy = Math.min(uh - 1, Math.floor(((y + 0.5) * uh) / h));
        for (let x = 0; x < w; x++) {
          if (cells[y * w + x]) lit[uy * uw + Math.min(uw - 1, Math.floor(((x + 0.5) * uw) / w))] = 1;
        }
      }
    }
    const cellsLit: number[] = [];
    for (let c = 0; c < lit.length; c++) if (lit[c]) cellsLit.push(c);
    if (!cellsLit.length) return;
    const side = squareSide(lit, uw, uh, cellsLit);
    // Bounds of the squares, in universe cells (a square's centre is its cell's centre).
    let minX = uw, minY = uh, maxX = 0, maxY = 0;
    for (const c of cellsLit) {
      const x = c % uw, y = (c - x) / uw;
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
    }
    const bw = maxX - minX + side, bh = maxY - minY + side;
    const margin = 16;
    const availW = Math.max(1, canvasElement.width - 2 * margin);
    const availH = Math.max(1, canvasElement.height - insetTop - insetBottom - 2 * margin);
    // As big as fits, never stretched; an LED capped at 160 px so a 1-LED device isn't a wall.
    const fit = (cols: number, rows: number) => Math.min(availW / cols, availH / rows, 160 / side);
    const upright = fit(bw, bh), turned = fit(bh, bw);
    const rotated = turned > upright * 1.05; // only turn it when that's clearly bigger
    const cell = Math.max(0.5 / side, rotated ? turned : upright);
    const cols = rotated ? bh : bw, rows = rotated ? bw : bh;
    const ox = (canvasElement.width - cols * cell) / 2;
    const oy = insetTop + margin + (availH - rows * cell) / 2;
    const size = side * cell;
    // Thin black edges so each LED reads as its own square, once they're big enough to show.
    const gap = size >= 6 ? Math.max(1, Math.round(size * 0.1)) : 0;
    const leds = cellsLit.map((c): Led => {
      const ux = c % uw, uy = (c - ux) / uw;
      // Square's centre within the bounds; 90° clockwise turns the top edge down the right side.
      let cx = ux - minX + side / 2, cy = uy - minY + side / 2;
      if (rotated) [cx, cy] = [bh - cy, cx];
      const x = ox + cx * cell, y = oy + cy * cell;
      return {
        src: c,
        x0: Math.round(x - size / 2) + Math.floor(gap / 2), x1: Math.round(x + size / 2) - Math.ceil(gap / 2),
        y0: Math.round(y - size / 2) + Math.floor(gap / 2), y1: Math.round(y + size / 2) - Math.ceil(gap / 2),
      };
    });
    universe = { uw, uh, leds };
  }

  // The closest two lit cells' Chebyshev distance: squares that wide, centred on their cells,
  // touch but never overlap. Searched ring by ring around each cell, only out to the best so far.
  function squareSide(lit: Uint8Array, uw: number, uh: number, cells: number[]): number {
    let best = Math.max(uw, uh);
    for (const c of cells) {
      const cx = c % uw, cy = (c - cx) / uw;
      for (let r = 1; r < best; r++) {
        let found = false;
        for (let dy = -r; dy <= r && !found; dy++) {
          const y = cy + dy;
          if (y < 0 || y >= uh) continue;
          const step = dy === -r || dy === r ? 1 : 2 * r; // whole top/bottom rows; sides only
          for (let dx = -r; dx <= r; dx += step) {
            const x = cx + dx;
            if (x >= 0 && x < uw && lit[y * uw + x]) { found = true; break; }
          }
        }
        if (found) { best = r; break; }
      }
      if (best === 1) break;
    }
    return best;
  }

  // The canvas the pattern renders at: the device's universe (largest strip width × tallest
  // height), so a single-strip device looks exactly the way the device renders it.
  function deviceRenderSize(): { width: number; height: number } | null {
    if (!shapes?.length) return null;
    const sizes = shapes.map(shapeSize).filter((z) => z.width > 0 && z.height > 0);
    if (!sizes.length) return null;
    return { width: Math.max(...sizes.map((z) => z.width)), height: Math.max(...sizes.map((z) => z.height)) };
  }

  function renderShapes(src: ImageData) {
    const u = universe;
    if (!ctx || !u) return;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvasElement.width, canvasElement.height);
    const sd = src.data, SW = src.width, SH = src.height;
    for (const l of u.leds) {
      const lx = l.src % u.uw, ly = (l.src - lx) / u.uw;
      const sy = Math.min(SH - 1, Math.floor(((ly + 0.5) * SH) / u.uh));
      const so = (sy * SW + Math.min(SW - 1, Math.floor(((lx + 0.5) * SW) / u.uw))) * 4;
      ctx.fillStyle = `rgb(${sd[so]},${sd[so + 1]},${sd[so + 2]})`;
      ctx.fillRect(l.x0, l.y0, Math.max(1, l.x1 - l.x0), Math.max(1, l.y1 - l.y0));
    }
  }

  function renderOutput() {
    if (!ctx || !offCtx || !outputNodeId) return;
    const data = $nodeOutputs.get(outputNodeId);
    if (!data) return;

    if (fullscreen && universe) { renderShapes(toScreen(data)); return; }

    offscreen.width = data.width;
    offscreen.height = data.height;
    offCtx.putImageData(toScreen(data), 0, 0); // LED values → screen (display only)

    ctx.imageSmoothingEnabled = false;
    ctx.clearRect(0, 0, canvasElement.width, canvasElement.height);
    ctx.drawImage(offscreen, 0, 0, canvasElement.width, canvasElement.height);
  }

  function animate() {
    renderOutput();
    animationFrame = requestAnimationFrame(animate);
  }

  function setupCanvas() {
    if (!canvasElement) return;
    if (fullscreen) {
      canvasElement.width = window.innerWidth;
      canvasElement.height = window.innerHeight;
      const dev = deviceRenderSize();
      if (dev) setRenderDimensions(dev.width, dev.height);
      // Otherwise match the screen dimensions for high-resolution rendering
      else setFullscreenDimensions(window.innerWidth, window.innerHeight);
      placeShapes();
    } else {
      canvasElement.width = width;
      canvasElement.height = height;
      // Reset to default dimensions for non-fullscreen mode
      resetToDefaultDimensions();
    }
  }

  onMount(() => {
    ctx = canvasElement.getContext('2d');
    setupCanvas();
    
    // Cleanup is returned from onMount: onDestroy can only be registered during component
    // init, so one called in here never ran and the listener outlived the page, throwing on
    // every resize once the canvas was gone.
    const resize = () => setupCanvas();
    if (fullscreen) window.addEventListener('resize', resize);

    animate();
    return () => window.removeEventListener('resize', resize);
  });

  onDestroy(() => {
    if (animationFrame) cancelAnimationFrame(animationFrame);
    // Reset render config when component is destroyed
    resetToDefaultDimensions();
  });

  // Watch for fullscreen prop changes and update canvas accordingly
  $: if (canvasElement) {
    shapes; insetTop; insetBottom;
    setupCanvas();
  }
</script>

<!-- Hidden flow keeps the rendering pipeline running -->
<div class="hidden-flow">
  <SvelteFlow
    bind:nodes={$flowNodes}
    bind:edges={$flowEdges}
    {nodeTypes}
    proOptions={{ hideAttribution: true }}
    nodesConnectable={false}
    edgesFocusable={false}
    nodesDraggable={false}
    elementsSelectable={false}
    panOnDrag={false}
    zoomOnScroll={false}
    zoomOnDoubleClick={false}
    zoomOnPinch={false}
  />
</div>

<!-- Visible canvas displaying the output node -->
<canvas 
  bind:this={canvasElement} 
  class="output-canvas"
  class:fullscreen
  style={fullscreen ? '' : `width: ${width}px; height: ${height}px;`}
></canvas>

<style>
  .hidden-flow {
    display: none;
  }

  .output-canvas {
    display: block;
    border-radius: 8px;
    image-rendering: pixelated;
  }

  .output-canvas.fullscreen {
    position: fixed;
    inset: 0;
    width: 100vw;
    height: 100vh;
    touch-action: none;
    border-radius: 0;
  }
</style>   