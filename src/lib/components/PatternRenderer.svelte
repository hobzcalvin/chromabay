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
  // own cell's centre; LEDs from several strips in one spot simply show that spot. Drawn as
  // square cells, centred, turned 90° when that makes it bigger on this screen.
  // Each LED is drawn larger than one cell: it takes the cells nearest it (a Voronoi fill, out to
  // half the typical spacing between LEDs so edge LEDs don't spread forever), so a
  // sparse layout — or a short strip sharing the space with a long one — shows no empty space
  // between LEDs. `owner` is, per universe cell, the lit cell it shows (-1: black).
  type Universe = { uw: number; uh: number; owner: Int32Array; img: ImageData; gaps: Path2D | null; rotated: boolean; cell: number; x: number; y: number };
  let universe: Universe | null = null;
  let stripCanvas = document.createElement('canvas');
  let stripCtx = stripCanvas.getContext('2d');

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
    const owner = growLeds(lit, uw, uh);
    const margin = 16;
    const availW = Math.max(1, canvasElement.width - 2 * margin);
    const availH = Math.max(1, canvasElement.height - insetTop - insetBottom - 2 * margin);
    // Square cells as big as fit, never stretched; capped so a 1-LED device isn't a wall.
    const fit = (cols: number, rows: number) => Math.min(availW / cols, availH / rows, 160);
    const upright = fit(uw, uh), turned = fit(uh, uw);
    const rotated = turned > upright * 1.05; // only turn it when that's clearly bigger
    const cell = Math.max(0.5, rotated ? turned : upright);
    const cols = rotated ? uh : uw, rows = rotated ? uw : uh;
    universe = {
      uw, uh, owner, img: new ImageData(uw, uh), gaps: ledGaps(owner, uw, uh, cell), rotated, cell,
      x: Math.round((canvasElement.width - cols * cell) / 2),
      y: Math.round(insetTop + margin + (availH - rows * cell) / 2),
    };
  }

  // Multi-source BFS (8-neighbour, so distances are Chebyshev: regions grow as squares) from every
  // lit cell, then each LED keeps the cells it won within the shared radius. Dense grids are
  // unchanged (every cell is its own LED).
  function growLeds(lit: Uint8Array, uw: number, uh: number): Int32Array {
    const n = uw * uh;
    const owner = new Int32Array(n).fill(-1), dist = new Int32Array(n);
    const queue = new Int32Array(n);
    let head = 0, tail = 0;
    for (let c = 0; c < n; c++) if (lit[c]) { owner[c] = c; queue[tail++] = c; }
    if (!tail) return owner;
    while (head < tail) {
      const c = queue[head++], cx = c % uw, cy = (c - cx) / uw;
      for (let dy = -1; dy <= 1; dy++) {
        const y = cy + dy;
        if (y < 0 || y >= uh) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const x = cx + dx;
          if (x < 0 || x >= uw) continue;
          const k = y * uw + x;
          if (owner[k] < 0) { owner[k] = owner[c]; dist[k] = dist[c] + 1; queue[tail++] = k; }
        }
      }
    }
    // Neighbouring regions → neighbouring LEDs; each LED's nearest-neighbour distance from them.
    const nn = new Map<number, number>();
    const meet = (a: number, b: number) => {
      const la = owner[a], lb = owner[b];
      if (la === lb) return;
      const d = Math.max(Math.abs((la % uw) - (lb % uw)), Math.abs(Math.floor(la / uw) - Math.floor(lb / uw)));
      if (d < (nn.get(la) ?? Infinity)) nn.set(la, d);
      if (d < (nn.get(lb) ?? Infinity)) nn.set(lb, d);
    };
    for (let y = 0; y < uh; y++) for (let x = 0; x < uw; x++) {
      const c = y * uw + x;
      if (x + 1 < uw) meet(c, c + 1);
      if (y + 1 < uh) {
        meet(c, c + uw);
        if (x + 1 < uw) meet(c, c + uw + 1);
        if (x > 0) meet(c, c + uw - 1);
      }
    }
    // One radius for all, from the typical spacing: half of it, so LEDs that far apart meet
    // with nothing between them, and edge LEDs grow outward by no more than that.
    const spacings = [...nn.values()].sort((a, b) => a - b);
    const radius = Math.floor((spacings[spacings.length >> 1] ?? 1) / 2);
    // Uneven spacing (an LED a cell further from its neighbour than the median) would leave a
    // slit; a closing (grow, then shrink) of the shape fills slits and notches up to that width
    // without growing its outer edge. Those cells go to whichever LED is nearest.
    const keep = new Uint8Array(n);
    for (let c = 0; c < n; c++) keep[c] = dist[c] <= radius ? 1 : 0;
    if (radius > 0) {
      const k = Math.max(1, Math.ceil(radius / 2));
      const closed = squareFilter(squareFilter(keep, uw, uh, k, 1), uw, uh, k, 0);
      for (let c = 0; c < n; c++) keep[c] |= closed[c];
    }
    for (let c = 0; c < n; c++) if (!keep[c]) owner[c] = -1;
    return owner;
  }

  // Dilate (want 1: any cell within k is set) or erode (want 0: any cell within k is clear) a
  // mask over a (2k+1)² square, rows then columns. Cells past the edge don't count.
  function squareFilter(m: Uint8Array, w: number, h: number, k: number, want: 0 | 1): Uint8Array {
    const pass = (src: Uint8Array, len: number, lines: number, at: (line: number, i: number) => number) => {
      const out = new Uint8Array(src.length);
      for (let l = 0; l < lines; l++) for (let i = 0; i < len; i++) {
        let hit = false;
        for (let j = Math.max(0, i - k); j <= Math.min(len - 1, i + k) && !hit; j++) hit = src[at(l, j)] === want;
        out[at(l, i)] = hit ? want : 1 - want;
      }
      return out;
    };
    const rows = pass(m, w, h, (y, x) => y * w + x);
    return pass(rows, h, w, (x, y) => y * w + x);
  }

  // Thin black lines where two LEDs' regions meet, so each reads as its own pixel; in universe
  // pixels (cell units × cell), merged into runs. None once the LEDs are too small to show them.
  function ledGaps(owner: Int32Array, uw: number, uh: number, cell: number): Path2D | null {
    // Typical LED size on screen: the median region's side.
    const area = new Map<number, number>();
    for (const o of owner) if (o >= 0) area.set(o, (area.get(o) ?? 0) + 1);
    const sides = [...area.values()].map(Math.sqrt).sort((a, b) => a - b);
    const led = (sides[sides.length >> 1] ?? 1) * cell;
    if (led < 6) return null;
    const g = Math.max(1, Math.round(led * 0.1));
    const path = new Path2D();
    const differ = (a: number, b: number) => owner[a] >= 0 && owner[b] >= 0 && owner[a] !== owner[b];
    for (let x = 1; x < uw; x++) {          // vertical lines, between columns x-1 and x
      for (let y = 0; y < uh; ) {
        if (!differ(y * uw + x - 1, y * uw + x)) { y++; continue; }
        const y0 = y;
        while (y < uh && differ(y * uw + x - 1, y * uw + x)) y++;
        path.rect(Math.round(x * cell - g / 2), Math.round(y0 * cell), g, Math.round((y - y0) * cell));
      }
    }
    for (let y = 1; y < uh; y++) {          // horizontal lines, between rows y-1 and y
      for (let x = 0; x < uw; ) {
        if (!differ((y - 1) * uw + x, y * uw + x)) { x++; continue; }
        const x0 = x;
        while (x < uw && differ((y - 1) * uw + x, y * uw + x)) x++;
        path.rect(Math.round(x0 * cell), Math.round(y * cell - g / 2), Math.round((x - x0) * cell), g);
      }
    }
    return path;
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
    if (!ctx || !stripCtx || !u) return;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvasElement.width, canvasElement.height);
    const sd = src.data, SW = src.width, SH = src.height, d = u.img.data;
    for (let c = 0; c < u.owner.length; c++) {
      const o = c * 4, led = u.owner[c];
      if (led < 0) { d[o + 3] = 0; continue; }
      const lx = led % u.uw, ly = (led - lx) / u.uw;
      const sy = Math.min(SH - 1, Math.floor(((ly + 0.5) * SH) / u.uh));
      const so = (sy * SW + Math.min(SW - 1, Math.floor(((lx + 0.5) * SW) / u.uw))) * 4;
      d[o] = sd[so]; d[o + 1] = sd[so + 1]; d[o + 2] = sd[so + 2]; d[o + 3] = 255;
    }
    if (stripCanvas.width !== u.uw || stripCanvas.height !== u.uh) { stripCanvas.width = u.uw; stripCanvas.height = u.uh; }
    stripCtx.putImageData(u.img, 0, 0);
    ctx.imageSmoothingEnabled = false;
    const cols = u.rotated ? u.uh : u.uw;
    ctx.save();
    if (u.rotated) {
      // 90° clockwise: the universe's top edge runs down the right side.
      ctx.translate(u.x + Math.round(cols * u.cell), u.y);
      ctx.rotate(Math.PI / 2);
    } else {
      ctx.translate(u.x, u.y);
    }
    ctx.drawImage(stripCanvas, 0, 0, Math.round(u.uw * u.cell), Math.round(u.uh * u.cell));
    if (u.gaps) { ctx.fillStyle = '#000'; ctx.fill(u.gaps); }
    ctx.restore();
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