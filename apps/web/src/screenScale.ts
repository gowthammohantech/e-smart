import { useSyncExternalStore } from 'react';
import { UIManager } from 'react-native';
import { SIDEBAR_FULL_MIN_WIDTH } from '@esmart/ui/theme/breakpoints';
import { setUiZoom, uiZoom } from '@esmart/ui/theme/uiScale';

/**
 * Draws the web app larger where it is read from further away, the way the browser's own zoom
 * would: on a TV-sized screen by itself, and anywhere in presentation mode (a projector is often
 * no wider than a laptop, so only the person presenting knows to ask for it). A phone and a
 * laptop are drawn as they always were: nothing here changes them unless presentation mode is on.
 *
 * The page is zoomed as a whole (CSS zoom on <html>) and React Native is told the window is that
 * much smaller, so every layout, breakpoint and menu works in the zoomed page's units.
 */

const STORAGE_KEY = 'esmart.presentationMode';

/** Screen widths (CSS px) past which the app is drawn larger by itself: a 4K TV, then a QHD one. */
const AUTO_STEPS = [
  { from: 3200, zoom: 1.5 },
  { from: 2400, zoom: 1.25 },
] as const;

/** What presentation mode adds on top. */
const PRESENTATION_STEP = 0.25;

const web = typeof window !== 'undefined' && typeof document !== 'undefined';
const viewport = web ? window.visualViewport : null;

// The viewport's own size getters, so the patched ones below can still read the real screen.
const real = (() => {
  if (!viewport) return null;
  const proto = Object.getPrototypeOf(viewport) as object;
  const width = Object.getOwnPropertyDescriptor(proto, 'width')?.get;
  const height = Object.getOwnPropertyDescriptor(proto, 'height')?.get;
  return width && height ? { width: () => width.call(viewport) as number, height: () => height.call(viewport) as number } : null;
})();

let presentation = web && readStored();
const listeners = new Set<() => void>();
let patched = false;

function readStored(): boolean {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function target(): number {
  if (!real || !viewport) return 1;
  const width = real.width() * viewport.scale;
  const auto = AUTO_STEPS.find((s) => width >= s.from)?.zoom ?? 1;
  const bumped = auto + PRESENTATION_STEP;
  // Presentation mode only while the larger page still has room for the sidebar's labels.
  return presentation && width / bumped >= SIDEBAR_FULL_MIN_WIDTH ? bumped : auto;
}

/**
 * Done once, the first time the page is zoomed: React Native reads the window's size from the
 * visual viewport and a view's place on screen from getBoundingClientRect, both in screen pixels;
 * these hand them back in the zoomed page's units. At a zoom of 1 they return what they always did.
 */
function patch() {
  if (patched || !viewport || !real) return;
  patched = true;
  Object.defineProperty(viewport, 'width', { configurable: true, get: () => real.width() / uiZoom() });
  Object.defineProperty(viewport, 'height', { configurable: true, get: () => real.height() / uiZoom() });
  type Measure = (node: unknown, callback: (x: number, y: number, width: number, height: number) => void) => void;
  const manager = UIManager as unknown as { measureInWindow: Measure };
  const measureInWindow = manager.measureInWindow.bind(manager);
  manager.measureInWindow = (node, callback) =>
    measureInWindow(node, (x, y, width, height) => {
      const z = uiZoom();
      callback(x / z, y / z, width / z, height / z);
    });
}

function apply() {
  const zoom = target();
  if (zoom === uiZoom()) return;
  if (zoom !== 1) patch();
  setUiZoom(zoom);
  document.documentElement.style.zoom = zoom === 1 ? '' : String(zoom);
  // React Native reads the window again, in the zoomed page's units now.
  viewport?.dispatchEvent(new Event('resize'));
}

function emit() {
  listeners.forEach((l) => l());
}

export function setPresentationMode(on: boolean): void {
  presentation = on;
  try {
    if (on) window.localStorage.setItem(STORAGE_KEY, '1');
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Private windows may refuse storage: the mode still holds for this visit.
  }
  apply();
  emit();
}

export function togglePresentationMode(): void {
  setPresentationMode(!presentation);
}

/** Whether presentation mode is on (it may not show on a screen too small to draw any larger). */
export function usePresentationMode(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => presentation,
    () => false,
  );
}

// Before the first render, so a big screen never flashes the laptop size first.
if (web) {
  apply();
  window.addEventListener('resize', apply);
  // Turned on or off in another tab of the app.
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    presentation = e.newValue === '1';
    apply();
    emit();
  });
}
