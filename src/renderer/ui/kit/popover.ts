import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { place, type Placement } from '../../logic/place.ts';

/** The callback of the latest render, for listeners that outlive a render. */
function useLatest(fn: () => void): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  return () => ref.current();
}

/** What Esc closes, the topmost last: a confirmation over Settings closes alone. */
const layers: Array<() => void> = [];

/** While `on`, Esc closes this layer before any other Esc handler (capture phase); one of them stops the agent. */
export function useEscape(close: () => void, on = true): void {
  const latest = useLatest(close);
  useLayoutEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      // Esc also cancels an input method's composition.
      if (e.key !== 'Escape' || e.isComposing || layers.at(-1) !== latest) return;
      e.preventDefault();
      e.stopPropagation();
      latest();
    };
    layers.push(latest);
    window.addEventListener('keydown', onKey, true);
    return () => {
      layers.splice(layers.indexOf(latest), 1);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [on]);
}

/** A surface placed again keeps no side of its previous placement. */
export function setPlacement(el: HTMLElement, p: Placement): void {
  el.style.left = `${p.left}px`;
  el.style.top = p.top !== undefined ? `${p.top}px` : '';
  el.style.bottom = p.bottom !== undefined ? `${p.bottom}px` : '';
}

/** Closes each open popover and gives the focus back to its button. */
const dismissals = new Set<() => void>();

/** A dialog calls this as it opens (a shortcut can open one over a popover, which would stay above it). */
export function dismissPopovers(): void {
  for (const dismiss of dismissals) dismiss();
}

/**
 * A surface beside the button that opened it, or at `at` (a context menu). Closes on Esc, on a
 * press outside, under a dialog, and when the button moves away from it. A press on the button itself
 * is left to the button, which closes what it opened; it looks pressed while the popover is open
 * (aria-expanded).
 */
export function Popover({ opener, at, align = 'start', role, label, cls = '', onClose, children }: {
  opener: HTMLElement; at?: { x: number; y: number } | undefined; align?: 'start' | 'end'; role: 'menu' | 'dialog'; label: string; cls?: string; onClose: () => void; children?: ComponentChildren;
}): VNode {
  const box = useRef<HTMLDivElement>(null);
  const shut = useLatest(onClose);
  const dismiss = () => {
    shut();
    opener.focus();
  };
  useLayoutEffect(() => {
    const el = box.current!;
    const anchor = at ? { left: at.x, right: at.x, top: at.y, bottom: at.y } : opener.getBoundingClientRect();
    const p = place(anchor, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }, align, at ? 0 : undefined);
    setPlacement(el, p);
    el.style.maxHeight = `${p.maxHeight}px`;
  }, [opener, at]);
  useLayoutEffect(() => {
    const start = opener.getBoundingClientRect();
    // The opener of a context menu is a whole row: a press on it is a press outside, and it has no expanded state.
    const button = !at && opener.hasAttribute('aria-haspopup');
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && !(button && opener.contains(t))) shut();
    };
    const onScroll = (e: Event) => {
      if (!(e.target as Node).contains(opener)) return;
      const r = opener.getBoundingClientRect();
      if (r.left !== start.left || r.top !== start.top) shut();
    };
    if (button) opener.setAttribute('aria-expanded', 'true');
    // Capture: a press elsewhere closes the popover before that element reacts, and scroll events do not bubble.
    dismissals.add(dismiss);
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', shut);
    window.addEventListener('resize', shut);
    return () => {
      if (button) opener.setAttribute('aria-expanded', 'false');
      dismissals.delete(dismiss);
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', shut);
      window.removeEventListener('resize', shut);
    };
  }, [opener, at]);
  useEscape(dismiss);
  return html`<div class=${`popover ${cls}`} role=${role} aria-label=${label} ref=${box}>${children}</div>`;
}
