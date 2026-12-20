<script lang="ts">
  // The 3D auto-layout's reconstruction as a spinning point cloud: every placed LED coloured by its
  // height (hollow = interpolated, not seen), plus where each scan was taken from. Drag to turn it.
  import type { TreeRecon } from '$lib/tree3d';
  let { recon }: { recon: TreeRecon } = $props();
  let canvas: HTMLCanvasElement;
  let yaw = 0, pitch = 0.25, dragging = false, lastX = 0, lastY = 0, spin = true, raf = 0;

  function draw() {
    if (!canvas) return;
    const W = canvas.clientWidth || 320, H = Math.round(W * 0.85), dpr = window.devicePixelRatio || 1;
    if (canvas.width !== W * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
    const ctx = canvas.getContext('2d'); if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#05070a'; ctx.fillRect(0, 0, W, H);
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    const S = H * 0.8;
    // trunk frame: y up (0 bottom..1 top), x/z horizontal → view
    const proj = (p: { x: number; y: number; z: number }) => {
      const x = cy * p.x + sy * p.z, z0 = -sy * p.x + cy * p.z, y = p.y - 0.5;
      const yy = cp * y - sp * z0, zz = sp * y + cp * z0;
      return { X: W / 2 + x * S, Y: H / 2 - yy * S, Z: zz };
    };
    // trunk
    const a = proj({ x: 0, y: 0, z: 0 }), b = proj({ x: 0, y: 1, z: 0 });
    ctx.strokeStyle = 'rgba(160,110,60,0.6)'; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(a.X, a.Y); ctx.lineTo(b.X, b.Y); ctx.stroke();
    // cameras (clamped to the view, drawn as small markers pointing in)
    ctx.fillStyle = 'rgba(96,165,250,0.9)'; ctx.font = '600 10px system-ui'; ctx.textAlign = 'center';
    recon.cameras.forEach((c, k) => {
      const r = Math.hypot(c.center.x, c.center.z) || 1, f = Math.min(1, 0.55 / r);
      const q = proj({ x: c.center.x * f, y: 0.5, z: c.center.z * f });
      ctx.beginPath(); ctx.arc(q.X, q.Y, 7, 0, 6.283); ctx.fill();
      ctx.fillStyle = '#05070a'; ctx.fillText(String(k + 1), q.X, q.Y + 3.5); ctx.fillStyle = 'rgba(96,165,250,0.9)';
    });
    // LEDs, back to front
    const pts = recon.pts3.map((p, i) => (p ? { ...proj(p), h: p.y, src: recon.source[i] } : null)).filter((p): p is NonNullable<typeof p> => !!p).sort((p, q) => p.Z - q.Z);
    for (const p of pts) {
      const hue = Math.round(300 * (1 - Math.min(1, Math.max(0, p.h))));
      const depth = 0.45 + 0.55 * Math.min(1, Math.max(0, (p.Z + 0.6) / 1.2));
      ctx.globalAlpha = depth;
      ctx.beginPath(); ctx.arc(p.X, p.Y, 2.6, 0, 6.283);
      if (p.src === 'interp') { ctx.strokeStyle = `hsl(${hue} 90% 60%)`; ctx.lineWidth = 1; ctx.stroke(); }
      else { ctx.fillStyle = `hsl(${hue} 90% 60%)`; ctx.fill(); }
    }
    ctx.globalAlpha = 1;
  }
  function loop() { if (spin && !dragging) yaw += 0.012; draw(); raf = requestAnimationFrame(loop); }
  $effect(() => { void recon; cancelAnimationFrame(raf); loop(); return () => cancelAnimationFrame(raf); });
  function down(e: PointerEvent) { dragging = true; spin = false; lastX = e.clientX; lastY = e.clientY; (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId); }
  function move(e: PointerEvent) { if (!dragging) return; yaw += (e.clientX - lastX) * 0.01; pitch = Math.max(-1.2, Math.min(1.2, pitch + (e.clientY - lastY) * 0.01)); lastX = e.clientX; lastY = e.clientY; }
  function up() { dragging = false; }
</script>

<!-- sentry-block: derived from camera captures. -->
<canvas bind:this={canvas} class="tp3 sentry-block" onpointerdown={down} onpointermove={move} onpointerup={up} onpointercancel={up}></canvas>

<style>
  .tp3 { width: 100%; border-radius: 8px; background: #05070a; touch-action: none; cursor: grab; display: block; }
</style>
