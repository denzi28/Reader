// Fast mode, for old tablets and phones: no animation, no blur behind the bars, lighter shadows, and pages drawn
// with fewer pixels, and the Liquid Glass controls in plain CSS. It is on by itself only in a browser with no
// hardware acceleration (liteGraphics.ts) until the reader chooses. Otherwise: a note tells people once that it exists (and recommends it where
// the device says it has little memory or few cores), and they switch it in the menu.
import { useSyncExternalStore } from 'react';
import { softwareGraphics } from './liteGraphics';

const KEY = 'reader.fast';

/** A device that will struggle: 2 GB of memory or less, or one or two processor cores. */
export function weakDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  const n = navigator as Navigator & { deviceMemory?: number };
  return (n.deviceMemory ?? 8) <= 2 || (n.hardwareConcurrency ?? 8) <= 2;
}

let on: boolean | null = null;
const listeners = new Set<() => void>();

export function fastOn(): boolean {
  if (on === null) {
    let saved: string | null = null;
    try { saved = localStorage.getItem(KEY); } catch { /* ignore */ }
    // Not chosen yet: on by itself in a browser with no hardware acceleration, where animation and blur stutter.
    on = saved === '1' || (saved === null && softwareGraphics);
  }
  return on;
}

/** Puts the choice on the page, where the stylesheet reads it. Called once as the app starts. */
export function applyFast() {
  if (typeof document === 'undefined') return;
  document.documentElement.toggleAttribute('data-fast', fastOn());
}

export function setFast(value: boolean) {
  on = value;
  try { localStorage.setItem(KEY, value ? '1' : '0'); } catch { /* ignore */ }
  applyFast();
  listeners.forEach((fn) => fn());
}

export function useFast(): boolean {
  return useSyncExternalStore((fn) => { listeners.add(fn); return () => listeners.delete(fn); }, fastOn, () => false);
}

/** True when things should not move: fast mode, or the device asks for less motion. */
export const calm = () => fastOn() || (typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches);

/** How many canvas pixels to draw per screen pixel: the screen's own density up to `cap`, and at most 1.5 in fast mode. */
export const pixelRatio = (cap: number) => Math.min(window.devicePixelRatio || 1, fastOn() ? Math.min(cap, 1.5) : cap);

// ---- the one-time note that fast mode exists -------------------------------------
const TIP = 'reader.fastTip';
export function fastTipSeen(): boolean {
  try { return localStorage.getItem(TIP) === '1'; } catch { return true; }
}
export function markFastTipSeen() {
  try { localStorage.setItem(TIP, '1'); } catch { /* ignore */ }
}
