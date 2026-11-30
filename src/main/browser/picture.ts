/**
 * The picture of a picked element, pure: what part of the page to take, at what resolution, and
 * the frame that marks the element on it. The inspector's highlight does not reach CDP screenshots
 * (Electron 45), so the frame is drawn into the bitmap.
 */
import type { Rect } from '../../shared/browser.ts';

/** Space around the element: a quarter of its size, at least this many CSS pixels. */
const MIN_MARGIN = 48;
/** Longest picture side (image pixels); models scale larger pictures down anyway. */
export const MAX_PICTURE_SIDE = 1200;
/** Elements smaller than this (CSS pixels, longest side) are taken at device resolution, so small text stays legible. */
const SMALL_ELEMENT = 200;
/** Device resolution is capped at this many image pixels per CSS pixel. */
const MAX_DETAIL = 2;
const FRAME_WIDTH = 2;
/** Magenta: rare in interfaces, so the frame is not mistaken for the page's own border. */
const FRAME_COLOR = { r: 255, g: 0, b: 170 };

/** What to take for an element. */
export interface PicturePlan {
  /** The part of the page to take, in viewport CSS pixels. */
  clip: Rect;
  /** Image pixels per CSS pixel. */
  factor: number;
  /** The element on the picture, in image pixels (its visible part). */
  frame: Rect;
  /** How far the element reaches past each edge of the viewport (CSS pixels); all 0 when it is wholly visible. */
  beyond: { top: number; right: number; bottom: number; left: number };
}

/**
 * Plans the picture of an element.
 * @param element The element's box in viewport CSS pixels (may reach past the viewport).
 * @param viewport The viewport size in CSS pixels.
 * @param dpr The page's device pixel ratio.
 * @returns The plan, or null when no part of the element is visible.
 */
export function planPicture(element: Rect, viewport: { width: number; height: number }, dpr: number): PicturePlan | null {
  const left = Math.max(0, element.x), top = Math.max(0, element.y);
  const right = Math.min(viewport.width, element.x + element.width), bottom = Math.min(viewport.height, element.y + element.height);
  if (right - left < 1 || bottom - top < 1) return null;
  const marginX = Math.max(MIN_MARGIN, element.width / 4), marginY = Math.max(MIN_MARGIN, element.height / 4);
  const cx = Math.max(0, left - marginX), cy = Math.max(0, top - marginY);
  const clip = { x: cx, y: cy, width: Math.min(viewport.width, right + marginX) - cx, height: Math.min(viewport.height, bottom + marginY) - cy };
  const detail = Math.max(element.width, element.height) < SMALL_ELEMENT ? Math.min(Math.max(dpr, 1), MAX_DETAIL) : 1;
  const factor = Math.min(detail, MAX_PICTURE_SIDE / clip.width, MAX_PICTURE_SIDE / clip.height);
  return {
    clip,
    factor,
    frame: { x: Math.round((left - cx) * factor), y: Math.round((top - cy) * factor), width: Math.round((right - left) * factor), height: Math.round((bottom - top) * factor) },
    beyond: {
      top: Math.max(0, Math.round(-element.y)),
      left: Math.max(0, Math.round(-element.x)),
      bottom: Math.max(0, Math.round(element.y + element.height - viewport.height)),
      right: Math.max(0, Math.round(element.x + element.width - viewport.width)),
    },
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
