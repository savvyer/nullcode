/** Where a popover goes beside its anchor. `bottom` is measured from the viewport's bottom edge, so a popover above its anchor grows away from it. */
export interface Placement { left: number; top?: number; bottom?: number; maxHeight: number }
export interface Box { left: number; top: number; right: number; bottom: number }

/** Space between a popover and its anchor, and between a popover and the window's edge. */
const GAP = 6;
const EDGE = 8;

/**
 * Below the anchor, or above it when only that side has the room (or more of it). A popover too
 * tall for its side scrolls: it never covers the anchor, where the next click would hit an item.
 */
export function place(anchor: Box, size: { width: number; height: number }, view: { width: number; height: number }, align: 'start' | 'end' = 'start', gap = GAP): Placement {
  const below = view.height - anchor.bottom - gap - EDGE;
  const above = anchor.top - gap - EDGE;
  const x = align === 'start' ? anchor.left : anchor.right - size.width;
  const left = Math.max(EDGE, Math.min(x, view.width - size.width - EDGE));
  return size.height <= below || below >= above
    ? { left, top: anchor.bottom + gap, maxHeight: Math.max(0, below) }
    : { left, bottom: view.height - anchor.top + gap, maxHeight: Math.max(0, above) };
}

/** Beside a menu item, on the side with the room; over the menu when neither has it. */
export function placeBeside(item: Box, size: { width: number; height: number }, view: { width: number; height: number }): Placement {
  const right = item.right + GAP;
  const left = item.left - GAP - size.width;
  const x = right + size.width <= view.width - EDGE ? right : left >= EDGE ? left : Math.max(EDGE, view.width - EDGE - size.width);
  const top = Math.max(EDGE, Math.min(item.top, view.height - EDGE - size.height));
  return { left: x, top, maxHeight: view.height - 2 * EDGE };
}
