/** Controls of a row of choices (under the composer): frameless, one size, a chevron on what opens a menu. */
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { L } from '../../i18n.ts';
import { I, IC } from './icons.ts';

/** A cut name shows at least this much; with less, the row takes its next step. */
const NAME_MIN = 56;

/**
 * Keeps a row of controls on one line: `data-fit` is the first step that fits, and a control's
 * `data-shrink` says what it gives up at each (styles.css, [data-fit]). Measured, not a container
 * query, because the names in the row have any length.
 */
export function useFitRow(): (row: HTMLElement | null) => void {
  const detach = useRef<(() => void) | null>(null);
  return useCallback((row: HTMLElement | null) => {
    detach.current?.();
    detach.current = null;
    if (!row) return;
    /** Whether the controls fit at this step. */
    const step = (n: number) => {
      row.dataset['fit'] = String(n);
      return (row.lastElementChild?.getBoundingClientRect().right ?? 0) <= row.getBoundingClientRect().right + 0.5;
    };
    const fit = () => {
      if (step(0) || step(1)) return;
      // Its own floor for each control, so that a short name stays whole while a long one is cut.
      const floors = [...row.querySelectorAll<HTMLElement>('[data-shrink^="name"]')].map((el) => {
        const name = el.querySelector('.pick-t')?.clientWidth ?? 0;
        return [el, Math.ceil(el.getBoundingClientRect().width - Math.max(0, name - NAME_MIN))] as const;
      });
      for (const [el, floor] of floors) el.style.setProperty('--fit-min', `${floor}px`);
      if (!step(2)) step(3);
    };
    const ro = new ResizeObserver(fit);
    ro.observe(row);
    // The controls re-render on their own, without the composer. A popover in the row takes none of its width.
    const mo = new MutationObserver((records) => {
      if (records.some(({ target: t }) => !(t instanceof Element ? t : t.parentElement)?.closest('.popover'))) fit();
    });
    mo.observe(row, { childList: true, subtree: true, characterData: true });
    detach.current = () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);
}

/** A button that shows the current choice and opens a menu or a popover. `shrink`: what it gives up in a narrow row (useFitRow). `tipWhenCut`: the whole text as a tooltip while the button shows a part of it. */
export function PickButton({ text, icon, tipWhenCut, popup = 'menu', shrink, framed, cls = '', children, ...rest }: { text: string; icon?: string; tipWhenCut?: boolean; popup?: 'menu' | 'dialog'; shrink?: 'label' | 'name-icon'; framed?: boolean; cls?: string; children?: ComponentChildren; [attribute: string]: unknown }): VNode {
  const label = useRef<HTMLSpanElement>(null);
  const [cut, setCut] = useState(false);
  useEffect(() => {
    const el = label.current;
    if (!tipWhenCut || !el) return;
    const sized = new ResizeObserver(() => setCut(el.scrollWidth > el.clientWidth));
    sized.observe(el);
    return () => sized.disconnect();
  }, [tipWhenCut, text]);
  return html`<button data-tip=${cut ? text : undefined} aria-haspopup=${popup} ...${rest} class=${`pick${framed ? ' framed' : ''} ${cls}`} data-shrink=${shrink}>${icon && html`<${I} d=${icon} />`}<span class="pick-t" ref=${label}>${text}</span>${children}<${I} d=${IC.chevDown} cls="chev" /></button>`;
}

/** An on/off choice as a borderless button of the composer row; `locked`: shown, but not the user's to change. */
export function PickToggle({ on, label, icon, tip, locked, onChange }: { on: boolean; label: string; icon: string; tip: string; locked?: boolean; onChange: (v: boolean) => void }): VNode {
  const state = on ? L('включён', 'on') : L('выключен', 'off');
  // aria-disabled, not disabled: the tooltip and focus still tell why it is locked.
  return html`<button class=${'pick wt' + (locked ? ' static' : '')} data-shrink="label" aria-label=${label} aria-pressed=${on} aria-disabled=${!!locked} data-tip=${`${label}: ${state}\n${tip}`}
    onClick=${() => { if (!locked) onChange(!on); }}><${I} d=${icon} /><span>${label}</span></button>`;
}
