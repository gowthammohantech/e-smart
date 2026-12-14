/**
 * How much larger than normal the web app is drawn: 1 on a phone and a laptop, more on a TV-sized
 * screen or in presentation mode (the web shell sets it, see apps/web/src/screenScale.ts). The page
 * is laid out in its own, zoomed units, but a box read off the screen (getBoundingClientRect, or
 * measureInWindow) comes back in the screen's pixels: unzoomRect turns one into page units, so a
 * menu dropped from it lands where the box is.
 */
let zoom = 1;

export function uiZoom(): number {
  return zoom;
}

export function setUiZoom(value: number): void {
  zoom = value;
}

export function unzoomRect<R extends { left: number; top: number; width: number; height: number }>(box: R): { x: number; y: number; width: number; height: number } {
  return { x: box.left / zoom, y: box.top / zoom, width: box.width / zoom, height: box.height / zoom };
}
