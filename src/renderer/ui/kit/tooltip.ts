import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import { place } from '../../logic/place.ts';

/** Before the first tip shows; the native `title` waits about a second and is too small to read. */
const DELAY = 400;
/** After a tip hides, the next one shows at once: the pointer is going along a row of buttons. */
const WARM = 500;
const ID = 'app-tip';

/**
 * The window's one tooltip, in place of the native `title`: an element gives its text in `data-tip`
 * (a `\n` breaks the line). It shows under the pointer or on keyboard focus, follows the text while
 * the element changes it, and stays away while the element's popover is open and after a press,
 * until the pointer leaves.
 */
export function Tooltips(): VNode | null {
  const [tip, setTip] = useState<{ el: HTMLElement; text: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    let timer = 0;
    let shown: HTMLElement | null = null;
    let hiddenAt = 0;
    /** Pressed or scrolled: no tip on it again until the pointer leaves it. */
    let spent: HTMLElement | null = null;
    const watch = new MutationObserver(() => {
      const text = shown?.dataset['tip'];
      if (!shown || !text || !shown.isConnected) hide();
      else setTip({ el: shown, text });
    });
    const show = (el: HTMLElement) => {
      const text = el.dataset['tip'];
      if (!text || el.getAttribute('aria-expanded') === 'true') return;
      shown = el;
      el.setAttribute('aria-describedby', ID);
      watch.observe(el, { attributes: true, attributeFilter: ['data-tip', 'aria-expanded'] });
      if (el.parentNode) watch.observe(el.parentNode, { childList: true });
      setTip({ el, text });
    };
    const hide = () => {
      clearTimeout(timer);
      if (!shown) return;
      if (shown.getAttribute('aria-describedby') === ID) shown.removeAttribute('aria-describedby');
      shown = null;
      hiddenAt = Date.now();
      watch.disconnect();
      setTip(null);
    };
    const aim = (el: HTMLElement | null) => {
      if (el === shown) return;
      const warm = shown !== null || Date.now() - hiddenAt < WARM;
      hide();
      if (!el || el === spent) return;
      if (warm) show(el);
      else timer = window.setTimeout(() => show(el), DELAY);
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
      spent = shown ?? spent;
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
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && shown) hide();
    };
    document.addEventListener('pointerover', onOver, true);
    document.documentElement.addEventListener('pointerleave', onLeave);
    window.addEventListener('pointerdown', onPress, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('focusin', onFocus);
    window.addEventListener('focusout', onBlur);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', hide);
    return () => {
      hide();
      document.removeEventListener('pointerover', onOver, true);
      document.documentElement.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('pointerdown', onPress, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('focusin', onFocus);
      window.removeEventListener('focusout', onBlur);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', hide);
    };
  }, []);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !tip) return;
    const r = tip.el.getBoundingClientRect();
    const w = el.offsetWidth;
    const mid = (r.left + r.right) / 2;
    const p = place({ left: mid - w / 2, right: mid + w / 2, top: r.top, bottom: r.bottom }, { width: w, height: el.offsetHeight }, { width: innerWidth, height: innerHeight });
    el.style.left = `${p.left}px`;
    el.style.top = p.top !== undefined ? `${p.top}px` : '';
    el.style.bottom = p.bottom !== undefined ? `${p.bottom}px` : '';
  }, [tip]);
  return tip && html`<div class="tip" role="tooltip" id=${ID} ref=${box}>${tip.text}</div>`;
}
