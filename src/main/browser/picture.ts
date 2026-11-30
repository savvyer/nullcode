/**
 * The picture of a picked element, pure: the whole viewport as the user sees it, at what
 * resolution, and the frame that marks the element on it. The whole viewport rather than a crop,
 * because front-end problems are mostly about where an element is and what is next to it; its exact
 * sizes and styles reach the agent as text. The inspector's highlight does not reach CDP
 * screenshots (Electron 45), so the frame is drawn into the bitmap.
 */
import type { Rect } from '../../shared/browser.ts';

/** Longest picture side (image pixels); models scale larger pictures down anyway. */
export const MAX_PICTURE_SIDE = 1200;
const FRAME_WIDTH = 2;
/** Magenta: rare in interfaces, so the frame is not mistaken for the page's own border. */
const FRAME_COLOR = { r: 255, g: 0, b: 170 };

/**
 * The bounding box of `DOM.getContentQuads` quads (viewport CSS pixels).
 * @returns The box, or null for no quads (an element without a box).
 */
export function quadsBox(quads: readonly number[][]): Rect | null {
  const xs = quads.flatMap((q) => [q[0]!, q[2]!, q[4]!, q[6]!]);
  const ys = quads.flatMap((q) => [q[1]!, q[3]!, q[5]!, q[7]!]);
  if (!xs.length) return null;
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** The picture of a picked element. */
export interface PicturePlan {
  /** The element's visible part, in viewport CSS pixels. */
  visible: Rect;
  /** Image pixels per CSS pixel: 1, or less for a viewport wider or taller than `MAX_PICTURE_SIDE`. */
  factor: number;
  /** The element on the picture, in image pixels (its visible part). */
  frame: Rect;
  /** How far the element reaches past each edge of the viewport (CSS pixels); all 0 when it is wholly visible. */
  beyond: { top: number; right: number; bottom: number; left: number };
  /** Some of `beyond` is not 0. */
  clipped: boolean;
}

/**
 * Plans the picture of an element.
 * @param element The element's box in viewport CSS pixels (may reach past the viewport).
 * @param viewport The viewport size in CSS pixels.
 * @returns The plan, or null when no part of the element is visible.
 */
export function planPicture(element: Rect, viewport: { width: number; height: number }): PicturePlan | null {
  const left = Math.max(0, element.x), top = Math.max(0, element.y);
  const right = Math.min(viewport.width, element.x + element.width), bottom = Math.min(viewport.height, element.y + element.height);
  if (right - left < 1 || bottom - top < 1) return null;
  const factor = Math.min(1, MAX_PICTURE_SIDE / viewport.width, MAX_PICTURE_SIDE / viewport.height);
  const visible = { x: left, y: top, width: right - left, height: bottom - top };
  const beyond = {
    top: Math.max(0, Math.round(-element.y)),
    left: Math.max(0, Math.round(-element.x)),
    bottom: Math.max(0, Math.round(element.y + element.height - viewport.height)),
    right: Math.max(0, Math.round(element.x + element.width - viewport.width)),
  };
  return {
    visible,
    factor,
    frame: { x: Math.round(visible.x * factor), y: Math.round(visible.y * factor), width: Math.round(visible.width * factor), height: Math.round(visible.height * factor) },
    beyond,
    clipped: Object.values(beyond).some((n) => n > 0),
  };
}

/**
 * Draws the frame around the element into a BGRA bitmap (as `nativeImage.toBitmap()` gives it),
 * just outside the element where there is room, so the element itself stays as the page drew it.
 * @param bitmap Pixels, changed in place.
 * @param size The bitmap's size.
 * @param frame The element on the picture (image pixels).
 */
export function drawFrame(bitmap: Buffer, size: { width: number; height: number }, frame: Rect): void {
  const set = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= size.width || y >= size.height) return;
    const i = (y * size.width + x) * 4;
    bitmap[i] = FRAME_COLOR.b;
    bitmap[i + 1] = FRAME_COLOR.g;
    bitmap[i + 2] = FRAME_COLOR.r;
    bitmap[i + 3] = 255;
  };
  const x0 = frame.x - FRAME_WIDTH, y0 = frame.y - FRAME_WIDTH;
  const x1 = frame.x + frame.width + FRAME_WIDTH - 1, y1 = frame.y + frame.height + FRAME_WIDTH - 1;
  for (let t = 0; t < FRAME_WIDTH; t++) {
    for (let x = x0; x <= x1; x++) {
      set(x, y0 + t);
      set(x, y1 - t);
    }
    for (let y = y0; y <= y1; y++) {
      set(x0 + t, y);
      set(x1 - t, y);
    }
  }
}
