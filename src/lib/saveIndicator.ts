// A tiny "saving… / saved ✓ / couldn't save" badge that pops out of the control you just
// changed, so settings that apply as you change them still say they did, right where you're
// looking (a status line elsewhere on the page can be scrolled out of view).
//
// Usage: `const t = saveStart()` when a change is on its way (it anchors to the control the
// user last touched, or pass one), then `saveDone(t)` or `saveFail(t, message)`. One badge at a
// time: a newer saveStart takes it over, and finishing an older token then does nothing.
//
// Plain DOM rather than a component because the anchor can be anywhere (a strip's pin box,
// a day-of-week button, a slider in a child panel) and the badge must follow it while the
// page scrolls. It sits in a fixed layer and re-reads the anchor's position every frame
// while it's visible (about a second), which costs nothing the rest of the time.

export type SaveToken = number;

let lastEl: Element | null = null;
let seq = 0;
let current: { token: number; anchor: Element; el: HTMLDivElement; raf: number; timer?: ReturnType<typeof setTimeout> } | null = null;

const CONTROL = 'input, select, textarea, button, [role="tab"], [role="button"]';

if (typeof document !== 'undefined') {
  const note = (e: Event) => {
    const t = e.target as Element | null;
    if (!t || !(t instanceof Element)) return;
    if (t.closest('.save-badge')) return;
    // A tap on a checkbox's label targets the label; prefer the control inside it.
    lastEl = t.closest(CONTROL) ?? t.querySelector?.(CONTROL) ?? t;
  };
  for (const type of ['pointerdown', 'input', 'change', 'keydown']) document.addEventListener(type, note, true);

  const style = document.createElement('style');
  style.textContent = `
  .save-badge { position: fixed; z-index: 10000; display: flex; align-items: center; gap: 0.35rem;
    pointer-events: none; transition: opacity 0.3s ease; font: 600 0.75rem/1.2 system-ui, -apple-system, sans-serif; }
  .save-badge .dot { width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center; flex: none;
    background: rgba(20, 20, 40, 0.85); box-shadow: 0 1px 4px rgba(0,0,0,0.4); }
  .save-badge .spin { width: 10px; height: 10px; border-radius: 50%; border: 2px solid rgba(255,255,255,0.3);
    border-top-color: #fff; animation: save-badge-spin 0.7s linear infinite; }
  .save-badge.ok .dot { background: #22c55e; color: #fff; font-size: 12px; }
  .save-badge.err .dot { background: #ef4444; color: #fff; font-size: 12px; }
  .save-badge .msg { background: #7f1d1d; color: #fff; padding: 0.3rem 0.5rem; border-radius: 8px; max-width: 16rem;
    box-shadow: 0 1px 6px rgba(0,0,0,0.4); }
  .save-badge.err { pointer-events: auto; cursor: pointer; }
  .save-badge.fade { opacity: 0; }
  @keyframes save-badge-spin { to { transform: rotate(360deg); } }`;
  document.head.appendChild(style);
}

/** The control the user last touched, to anchor a save that goes out later (debounced). */
export function lastTouched(): Element | null { return lastEl; }

function clear() {
  if (!current) return;
  cancelAnimationFrame(current.raf);
  clearTimeout(current.timer);
  current.el.remove();
  current = null;
}

function place() {
  if (!current) return;
  const { anchor, el } = current;
  if (!anchor.isConnected) { clear(); return; }
  const r = anchor.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) { el.style.visibility = 'hidden'; }
  else {
    el.style.visibility = '';
    const vw = document.documentElement.clientWidth;
    if (el.classList.contains('err')) {
      // Error: a pill under the control, right-aligned with it, so the reason is readable.
      el.style.top = `${r.bottom + 4}px`;
      el.style.left = '';
      el.style.right = `${Math.max(4, vw - r.right)}px`;
    } else {
      // Pops out of the control's right edge, vertically centred; on a small control (a
      // checkbox, a day button) up and to the right instead, so it doesn't cover its label.
      const small = r.width < 40;
      el.style.top = small ? `${r.top - 11}px` : `${r.top + r.height / 2 - 9}px`;
      el.style.right = '';
      el.style.left = `${Math.min(vw - 22, r.right - 7)}px`;
    }
  }
  current.raf = requestAnimationFrame(place);
}

/** Show the spinner on `anchor` (default: the control last touched). */
export function saveStart(anchor: Element | null = lastEl): SaveToken {
  const token = ++seq;
  clear();
  if (typeof document === 'undefined' || !anchor) return token;
  const el = document.createElement('div');
  el.className = 'save-badge';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-label', 'Saving');
  el.innerHTML = '<span class="dot"><span class="spin"></span></span>';
  document.body.appendChild(el);
  current = { token, anchor, el, raf: 0 };
  place();
  return token;
}

/** Swap the spinner for a green check, then fade out. */
export function saveDone(token: SaveToken) {
  if (!current || current.token !== token) return;
  const c = current;
  c.el.classList.add('ok');
  c.el.setAttribute('aria-label', 'Saved');
  c.el.innerHTML = '<span class="dot">✓</span>';
  c.timer = setTimeout(() => {
    c.el.classList.add('fade');
    c.timer = setTimeout(() => { if (current === c) clear(); }, 300);
  }, 1100);
}

/** Show what went wrong under the control; stays a few seconds (tap to dismiss). */
export function saveFail(token: SaveToken, message: string) {
  if (!current || current.token !== token) return;
  const c = current;
  c.el.classList.add('err');
  c.el.setAttribute('aria-label', message);
  c.el.innerHTML = '';
  const msg = document.createElement('span');
  msg.className = 'msg';
  msg.textContent = message;
  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.textContent = '!';
  c.el.append(msg, dot);
  c.el.onclick = () => { if (current === c) clear(); };
  c.timer = setTimeout(() => {
    c.el.classList.add('fade');
    c.timer = setTimeout(() => { if (current === c) clear(); }, 300);
  }, 5000);
}

/** Problem with the value itself (nothing was sent): the same red pill, on the control. */
export function showProblem(message: string, anchor: Element | null = lastEl) {
  saveFail(saveStart(anchor), message);
}
