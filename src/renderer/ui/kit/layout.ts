import type { Signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';

const SHOWN = 'nc-shown';

/** A textarea that grows with its text up to 200px; it refits when its width changes, since its text then wraps anew. */
export function useAutoGrow(ref: { current: HTMLTextAreaElement | null }, inputs: readonly unknown[]): void {
  const fit = () => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  };
  useLayoutEffect(fit, inputs);
  // Keyed on the element: the subagent panel mounts its field only once it can write.
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let w = 0;
    const ro = new ResizeObserver(([e]) => {
      const nw = Math.round(e?.contentRect.width ?? 0);
      if (nw !== w) {
        w = nw;
        fit();
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref.current]);
}

/** The focused control is gone with what it was for: the focus goes here instead. */
export function refocus(selector: string): void {
  requestAnimationFrame(() => { if (document.activeElement === document.body) document.querySelector<HTMLElement>(selector)?.focus(); });
}

/** Scrolls a `useStickToBottom` element to show `child` at its top; it follows the growth again once the user is at the end. */
export function showInStuck(el: HTMLElement, child: Element): void {
  child.scrollIntoView({ block: 'start' });
  el.dispatchEvent(new Event(SHOWN));
}

/** How close to the end, in pixels, scrolling down has to come to follow the growth again. */
const REATTACH = 24;

/**
 * A ref that keeps a scrolling element at the bottom while its content grows, until the user
 * scrolls up, however little, or opens a card too tall to show from its top; scrolling back
 * down to the end resumes it. Only while `follow` holds: an element that stopped growing opens at its top. A change in `reset`
 * attaches anew, at the bottom.
 */
export function useStickToBottom(follow: boolean, ...reset: unknown[]): (el: HTMLElement | null) => void {
  const following = useRef(follow);
  following.current = follow;
  const detach = useRef<(() => void) | null>(null);
  return useCallback((el: HTMLElement | null) => {
    detach.current?.();
    detach.current = null;
    if (!el) return;
    let stick = true;
    let last = 0;
    /** What the user just clicked to open. */
    let opened: Element | null = null;
    const track = () => {
      const top = el.scrollTop;
      const gap = el.scrollHeight - top - el.clientHeight;
      // Content that shrinks also moves the position up, but leaves it at the end.
      if (gap < 1 || (top > last && gap < REATTACH)) stick = true;
      else if (top < last) stick = false;
      last = top;
    };
    const shown = () => {
      stick = false;
      last = el.scrollTop;
    };
    const toEnd = () => {
      el.scrollTop = el.scrollHeight;
      last = el.scrollTop;
    };
    const grown = () => {
      // The user may have scrolled since the last scroll event, which comes only once per frame.
      track();
      const card = opened;
      opened = null;
      if (!stick || !following.current) return;
      if (!card) return toEnd();
      // The user opens a card to read it from its top: what it adds must not scroll that away.
      const room = Math.max(0, card.getBoundingClientRect().top - el.getBoundingClientRect().top);
      stick = el.scrollHeight - el.scrollTop - el.clientHeight <= room;
      if (stick) return toEnd();
      el.scrollTop += room;
      last = el.scrollTop;
    };
    const onClick = (e: MouseEvent) => {
      opened = (e.target as Element).closest('[aria-expanded="false"]:not([aria-haspopup])');
    };
    const mo = new MutationObserver(grown);
    // Also what adds no nodes: a taller composer takes height from the element, an image loads in it.
    const ro = new ResizeObserver(grown);
    for (const box of [el, ...el.children]) ro.observe(box);
    el.addEventListener('scroll', track);
    el.addEventListener(SHOWN, shown);
    el.addEventListener('click', onClick, true);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    if (following.current) toEnd();
    detach.current = () => {
      mo.disconnect();
      ro.disconnect();
      el.removeEventListener('scroll', track);
      el.removeEventListener(SHOWN, shown);
      el.removeEventListener('click', onClick, true);
    };
  }, reset);
}

export interface WidthLimits { def: number; min: number; max: number }

/** The width signal persists itself (src/renderer/ui/state.ts). `side`: `r` for the sidebar's right edge, `l` for the panel's left edge. */
export function Resizer({ side, sig, lim, label }: { side: 'r' | 'l'; sig: Signal<number>; lim: WidthLimits; label: string }): VNode {
  const [active, setActive] = useState(false);
  const clamp = (v: number) => Math.round(Math.min(lim.max, Math.max(lim.min, v)));
  const commit = (v: number) => {
    sig.value = clamp(v);
  };
  // The layout may show less than the signal holds, to leave the chat its minimum width.
  const shown = (el: HTMLElement) => el.parentElement!.offsetWidth;
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const el = e.currentTarget as HTMLElement;
    const w0 = shown(el);
    el.setPointerCapture(e.pointerId);
    setActive(true);
    document.body.classList.add('resizing');
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      sig.value = clamp(side === 'r' ? w0 + dx : w0 - dx);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setActive(false);
      document.body.classList.remove('resizing');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }
  function key(e: KeyboardEvent) {
    const grow = side === 'r' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = side === 'r' ? 'ArrowLeft' : 'ArrowRight';
    const w = shown(e.currentTarget as HTMLElement);
    if (e.key === grow) commit(w + 16);
    else if (e.key === shrink) commit(w - 16);
    else if (e.key === 'Home') commit(lim.def);
    else return;
    e.preventDefault();
  }
  return html`<div class=${'resizer ' + side + (active ? ' active' : '')} role="separator" aria-orientation="vertical" tabindex="0"
    aria-label=${label} aria-valuenow=${sig.value} aria-valuemin=${lim.min} aria-valuemax=${lim.max} data-tip=${label}
    onPointerDown=${down} onKeyDown=${key} onDblClick=${() => commit(lim.def)}></div>`;
}
