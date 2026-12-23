import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { place } from '../../logic/place.ts';
import { setPlacement } from './popover.ts';

/** Before the first tip shows; the native `title` waits about a second and is too small to read. */
const DELAY = 400;
/** After a tip hides, the next one shows at once: the pointer is going along a row of buttons. */
const WARM = 500;
const ID = 'app-tip';

/**
 * The window's one tooltip, in place of the native `title`: an element gives its text in `data-tip`
 * (a `\n` breaks the line). It shows under the pointer or on keyboard focus, follows the text while
 * the element changes it, and stays away while the element's popover is open and after a press,
 * until the pointer leaves. It opens above an element inside `data-tip-above`.
 */
export function Tooltips(): VNode | null {
  const [tip, setTip] = useState<{ el: HTMLElement; text: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    let timer = 0;
    let pending: HTMLElement | null = null;
    let shown: HTMLElement | null = null;
    let text = '';
    let hiddenAt = 0;
    /** Pressed or scrolled: no tip on it again until the pointer leaves it. */
    let spent: HTMLElement | null = null;
    // The parent's children too: an element removed under the pointer gets no pointerout.
    const watch = new MutationObserver(() => {
      const next = shown?.dataset['tip'];
      if (!shown || !next || !shown.isConnected || shown.getAttribute('aria-expanded') === 'true') hide();
      else if (next !== text) setTip({ el: shown, text: (text = next) });
    });
    const show = (el: HTMLElement) => {
      pending = null;
      const next = el.dataset['tip'];
      if (!next || !el.isConnected || el.getAttribute('aria-expanded') === 'true') return;
      shown = el;
      text = next;
      el.setAttribute('aria-describedby', ID);
      watch.observe(el, { attributes: true, attributeFilter: ['data-tip', 'aria-expanded'] });
      if (el.parentNode) watch.observe(el.parentNode, { childList: true });
      setTip({ el, text });
    };
    const hide = () => {
      clearTimeout(timer);
      pending = null;
      if (!shown) return;
      if (shown.getAttribute('aria-describedby') === ID) shown.removeAttribute('aria-describedby');
      shown = null;
      hiddenAt = Date.now();
      watch.disconnect();
      setTip(null);
    };
    const aim = (el: HTMLElement | null) => {
      // The pointer crossing the element's own children does not restart the delay.
      if (el === shown || (el && el === pending)) return;
      const warm = shown !== null || Date.now() - hiddenAt < WARM;
      hide();
      if (!el || el === spent) return;
      if (warm) show(el);
      else {
        pending = el;
        timer = window.setTimeout(() => show(el), DELAY);
      }
    };
    const target = (e: Event) => (e.target instanceof Element ? e.target.closest<HTMLElement>('[data-tip]') : null);
    const onOver = (e: PointerEvent) => {
      const el = target(e);
      if (spent && el !== spent) spent = null;
      if (e.pointerType !== 'touch') aim(el);
    };
    const onLeave = (e: PointerEvent) => {
      if (!e.relatedTarget) {
        spent = null;
        aim(null);
      }
    };
    const onPress = () => {
      spent = shown ?? pending ?? spent;
      hide();
      hiddenAt = 0;
    };
    const onScroll = (e: Event) => {
      if (shown && (e.target as Node).contains(shown)) onPress();
    };
    const onFocus = (e: FocusEvent) => {
      const el = target(e);
      if (el && el === e.target && el.matches(':focus-visible')) aim(el);
    };
    const onBlur = (e: FocusEvent) => {
      if (e.target === shown) hide();
    };
    const off = new AbortController();
    const { signal } = off;
    // Capture: scroll events do not bubble, and a press hides the tip before the element reacts.
    document.addEventListener('pointerover', onOver, { capture: true, signal });
    document.documentElement.addEventListener('pointerleave', onLeave, { signal });
    window.addEventListener('pointerdown', onPress, { capture: true, signal });
    window.addEventListener('scroll', onScroll, { capture: true, signal });
    window.addEventListener('focusin', onFocus, { signal });
    window.addEventListener('focusout', onBlur, { signal });
    // Any key, as the native title: a shortcut can hide or move the element without a pointer event.
    window.addEventListener('keydown', hide, { capture: true, signal });
    window.addEventListener('blur', hide, { signal });
    return () => {
      hide();
      off.abort();
    };
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !tip) return;
    const r = tip.el.getBoundingClientRect();
    const w = el.offsetWidth;
    const mid = (r.left + r.right) / 2;
    const anchor = { left: mid - w / 2, right: mid + w / 2, top: r.top, bottom: r.bottom };
    // No room below: `place` then goes above.
    if (tip.el.closest('[data-tip-above]')) anchor.bottom = innerHeight;
    setPlacement(el, place(anchor, { width: w, height: el.offsetHeight }, { width: innerWidth, height: innerHeight }));
  }, [tip]);
  return tip && html`<div class="tip" role="tooltip" id=${ID} ref=${box}>${tip.text}</div>`;
}
