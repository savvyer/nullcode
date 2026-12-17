import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { place } from '../../logic/place.ts';

/** The callback of the latest render, for listeners that outlive a render. */
function useLatest(fn: () => void): () => void {
  const ref = useRef(fn);
  ref.current = fn;
  return () => ref.current();
}

/** Esc closes a popover or dialog before any other Esc handler (capture phase). */
export function useEscape(close: () => void): void {
  const latest = useLatest(close);
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      latest();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
}

/**
 * A surface beside the button that opened it, or at `at` (a context menu). Closes on Esc, a press
 * outside, and when the button moves away from it. A press on the button itself is left to the
 * button, which closes what it opened; it looks pressed while the popover is open (aria-expanded).
 */
export function Popover({ opener, at, align = 'start', role, label, cls = '', onClose, children }: {
  opener: HTMLElement; at?: { x: number; y: number } | undefined; align?: 'start' | 'end'; role: 'menu' | 'dialog'; label: string; cls?: string; onClose: () => void; children?: ComponentChildren;
}): VNode {
  const box = useRef<HTMLDivElement>(null);
  const shut = useLatest(onClose);
  useLayoutEffect(() => {
    const el = box.current!;
    const anchor = at ? { left: at.x, right: at.x, top: at.y, bottom: at.y } : opener.getBoundingClientRect();
    const p = place(anchor, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }, align, at ? 0 : undefined);
    el.style.left = `${p.left}px`;
    if (p.top !== undefined) el.style.top = `${p.top}px`;
    if (p.bottom !== undefined) el.style.bottom = `${p.bottom}px`;
    el.style.maxHeight = `${p.maxHeight}px`;
  }, [opener, at]);
  useLayoutEffect(() => {
    const start = opener.getBoundingClientRect();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && (at || !opener.contains(t))) shut();
    };
    const onScroll = (e: Event) => {
      if (!(e.target as Node).contains(opener)) return;
      const r = opener.getBoundingClientRect();
      if (r.left !== start.left || r.top !== start.top) shut();
    };
    // A context menu opens from a row, which is not a button that can be expanded.
    const button = !at && opener.hasAttribute('aria-haspopup');
    if (button) opener.setAttribute('aria-expanded', 'true');
    // Capture: a press elsewhere closes the popover before that element reacts, and scroll events do not bubble.
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', shut);
    window.addEventListener('resize', shut);
    return () => {
      if (button) opener.setAttribute('aria-expanded', 'false');
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', shut);
      window.removeEventListener('resize', shut);
    };
  }, [opener, at]);
  useEscape(() => {
    onClose();
    opener.focus();
  });
  return html`<div class=${`popover ${cls}`} role=${role} aria-label=${label} ref=${box}>${children}</div>`;
}
