/**
 * Motion for the in-app preview. Best effort, like audioPreview.ts: the real motion reactivity
 * happens on the device, from its own motion sensor; this only makes motion patterns look alive
 * while you edit them.
 *
 *   'simulated' (default)  the WASM engine's deterministic rocking display
 *                          (Motion::simulate in native/MotionInput.h): tilting back and forth,
 *                          a tap every 4 s, a shake every 12 s. No permission prompt.
 *   'phone'                this phone's or tablet's own motion sensor (DeviceMotionEvent),
 *                          run through the SAME C++ processor the firmware uses. Hold the phone
 *                          upright facing you: its screen is the display.
 */
import { writable, get } from 'svelte/store';

export type PreviewMotionSource = 'simulated' | 'phone';

export const previewMotionSource = writable<PreviewMotionSource>('simulated');
export const previewMotionError = writable<string | null>(null);

// Matches Motion::Source in native/MotionInput.h.
const SOURCE_LIVE = 1, SOURCE_SIMULATED = 2;
const G = 9.80665;

function wasm(): any {
  return typeof window !== 'undefined' ? (window as any).getWasmModule?.() : null;
}

let listener: ((e: DeviceMotionEvent) => void) | null = null;
let lastT = 0;
// accelerationIncludingGravity per the spec (and on Android) reads +1 g UP at rest, like the
// board's sensor. iOS / iPadOS (Safari and WKWebView, so the app too) report it the other way
// round, as gravity itself: lying face up gives z = -9.8 there instead of +9.8. Left as is,
// water falls toward the top of the phone.
function isAppleMobile(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /iPad|iPhone|iPod/.test(navigator.userAgent)
    // iPadOS asks for desktop sites as a Mac; a Mac with a touch screen is an iPad.
    || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
}

export function phoneMotionAvailable(): boolean {
  return typeof window !== 'undefined' && 'DeviceMotionEvent' in window;
}

export async function startPhoneMotion(): Promise<boolean> {
  previewMotionError.set(null);
  if (get(previewMotionSource) === 'phone') return true;
  if (!phoneMotionAvailable()) {
    previewMotionError.set('This device has no motion sensor.');
    return false;
  }
  try {
    const DME = (window as any).DeviceMotionEvent;
    if (typeof DME.requestPermission === 'function') {
      const r = await DME.requestPermission(); // iOS: must come from a tap
      if (r !== 'granted') { previewMotionError.set('Motion permission was denied.'); return false; }
    }
  } catch (e: any) {
    previewMotionError.set(`Motion unavailable: ${e?.message ?? e}`);
    return false;
  }
  lastT = 0;
  let got = false;
  const sign = isAppleMobile() ? -1 : 1;
  listener = (e: DeviceMotionEvent) => {
    const a = e.accelerationIncludingGravity;
    if (!a || a.x == null || a.y == null || a.z == null) return;
    got = true;
    const r = e.rotationRate;
    const now = performance.now();
    const dt = lastT ? Math.min(200, now - lastT) : (e.interval || 16);
    lastT = now;
    // Device frame: x right, y up, z out of the screen. Pattern frame: x right, y DOWN, z toward you.
    const ax = sign * a.x / G, ay = -sign * a.y / G, az = sign * a.z / G;
    const rx = r?.beta ?? 0, ry = -(r?.gamma ?? 0), rz = r?.alpha ?? 0;
    wasm()?._pushMotionSample?.(ax, ay, az, rx, ry, rz, dt);
  };
  window.addEventListener('devicemotion', listener);
  wasm()?._setMotionSource?.(SOURCE_LIVE);
  previewMotionSource.set('phone');
  // Desktop browsers have the API but never fire it.
  setTimeout(() => {
    if (!got && get(previewMotionSource) === 'phone') {
      stopPhoneMotion();
      previewMotionError.set('No motion sensor answered (try it on a phone).');
    }
  }, 1500);
  return true;
}

export function stopPhoneMotion() {
  if (listener) window.removeEventListener('devicemotion', listener);
  listener = null;
  wasm()?._setMotionSource?.(SOURCE_SIMULATED);
  previewMotionSource.set('simulated');
}

export async function togglePhoneMotion(): Promise<void> {
  if (get(previewMotionSource) === 'phone') stopPhoneMotion();
  else await startPhoneMotion();
}

export { liveUsesMotion as usesMotion } from './patternAudio';
