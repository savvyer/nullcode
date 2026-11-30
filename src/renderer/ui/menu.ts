/**
 * A popup menu at a point (right click or a "…" button): an overlay driven by one signal; opening
 * one replaces the previous.
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { tx, type Tx } from '../i18n.ts';
import { I, IC } from './icons.ts';

export interface MenuItem {
  label: Tx | string;
  icon: string;
  danger?: boolean;
  /** Text at the right (a size, a shortcut). */
  hint?: string;
  /** The current choice of a list: a check mark instead of the icon. */
  checked?: boolean;
  /** Heading shown above this item when it differs from the previous item's. */
  section?: Tx | string;
  run: () => void;
}

/** The open menu: viewport point of its top-left corner (clamped on screen) and its items. */
export const menu = signal<{ x: number; y: number; label: string; items: MenuItem[]; opener: HTMLElement } | null>(null);

/**
 * Opens a menu under a "…" button, or at the pointer of a right click.
 * @param e The click or contextmenu event.
 * @param label Accessible name of the menu.
 * @param items Menu items.
 */
export function openMenu(e: MouseEvent, label: string, items: MenuItem[]): void {
  e.preventDefault();
  e.stopPropagation();
  const opener = e.currentTarget as HTMLElement;
  // A keyboard context menu (Shift+F10, the menu key) has no pointer position: anchor to the element.
  if (e.type === 'contextmenu' && (e.clientX || e.clientY)) {
    menu.value = { x: e.clientX, y: e.clientY, label, items, opener };
    return;
  }
  const r = opener.getBoundingClientRect();
  menu.value = { x: r.left, y: r.bottom + 4, label, items, opener };
}

export function Menu(): VNode | null {
  const m = menu.value;
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!m || !el) return setPos(null);
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    setPos({ x: Math.max(4, Math.min(m.x, innerWidth - w - 4)), y: m.y + h > innerHeight - 4 ? Math.max(4, m.y - h - 8) : m.y });
    el.querySelector<HTMLButtonElement>('button')?.focus();
  }, [m]);
  useEffect(() => {
    if (!m) return;
    const close = () => { menu.value = null; };
    const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) close(); };
    const onKey = (e: KeyboardEvent) => {
      const items = [...(box.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'Escape') {
        close();
        m.opener.focus();
      }
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus();
      else if (e.key !== 'Tab') return;
      e.preventDefault();
      e.stopPropagation();
    };
    // Capture: a mousedown elsewhere closes the menu before that element reacts; Esc goes to the menu first.
    window.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', close);
    window.addEventListener('resize', close);
    window.addEventListener('wheel', close, { passive: true });
    return () => {
      window.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', close);
      window.removeEventListener('resize', close);
      window.removeEventListener('wheel', close);
    };
  }, [m]);
  if (!m) return null;
  const style = pos ? { left: `${pos.x}px`, top: `${pos.y}px` } : { left: `${m.x}px`, top: `${m.y}px`, visibility: 'hidden' };
  return html`<div class="menu" role="menu" aria-label=${m.label} ref=${box} style=${style} onContextMenu=${(e: MouseEvent) => e.preventDefault()}>
    ${m.items.map((it, i) => {
      const head = it.section && (i === 0 || tx(m.items[i - 1]!.section ?? '') !== tx(it.section)) ? html`<div class="menu-h" role="presentation">${tx(it.section)}</div>` : null;
      return html`${head}<button key=${i} role=${it.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked=${it.checked} class=${it.danger ? 'danger' : ''} onClick=${() => { menu.value = null; it.run(); }}><${I} d=${it.checked ? IC.check : it.icon} cls=${it.checked === false ? 'off' : ''} /><span class="menu-l">${tx(it.label)}</span>${it.hint && html`<span class="menu-hint">${it.hint}</span>`}</button>`;
    })}
  </div>`;
}
