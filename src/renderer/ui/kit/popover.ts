import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { place } from '../../logic/place.ts';

/** Esc closes a dialog before any other Esc handler (capture phase). */
export function useEscape(open: boolean, close: () => void): void {
  useLayoutEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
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
  // The listeners below outlive a render; they must not close with the callback of the first one.
  const close = useRef(onClose);
  close.current = onClose;
  useLayoutEffect(() => {
    const el = box.current!;
    el.style.maxHeight = '';
    const p = at
      ? place({ left: at.x, right: at.x, top: at.y, bottom: at.y }, { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }, align, 0)
      : place(opener.getBoundingClientRect(), { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }, align);
    el.style.left = `${p.left}px`;
    el.style.top = p.top === undefined ? 'auto' : `${p.top}px`;
    el.style.bottom = p.bottom === undefined ? 'auto' : `${p.bottom}px`;
    el.style.maxHeight = `${p.maxHeight}px`;
  }, [opener, at]);
  useLayoutEffect(() => {
    const start = opener.getBoundingClientRect();
    const shut = () => close.current();
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!box.current?.contains(t) && (at || !opener.contains(t))) shut();
    };
    const onScroll = () => {
      const r = opener.getBoundingClientRect();
      if (r.left !== start.left || r.top !== start.top) shut();
    };
    if (!at) opener.setAttribute('aria-expanded', 'true');
    // Capture: a press elsewhere closes the popover before that element reacts, and scroll events do not bubble.
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('blur', shut);
    window.addEventListener('resize', shut);
    return () => {
      if (!at) opener.setAttribute('aria-expanded', 'false');
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', shut);
      window.removeEventListener('resize', shut);
    };
  }, [opener, at]);
  useEscape(true, () => {
    close.current();
    opener.focus();
  });
  return html`<div class=${`popover ${cls}`} role=${role} aria-label=${label} ref=${box}>${children}</div>`;
}
