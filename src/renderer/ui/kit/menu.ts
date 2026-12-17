/** One signal drives the menu overlay: opening one replaces the previous. */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { tx, type Tx } from '../../i18n.ts';
import { IC } from './icons.ts';
import { OptionRow } from './option.ts';
import { Popover } from './popover.ts';

export interface MenuItem {
  label: Tx | string;
  icon: string;
  danger?: boolean;
  disabled?: boolean;
  /** Text at the right (a size, a shortcut). */
  hint?: string;
  /** The current choice of a list: a check mark instead of the icon. */
  checked?: boolean;
  /** Heading shown above this item when it differs from the previous item's. */
  section?: Tx | string;
  /** A line above this item. */
  divider?: boolean;
  run: () => void;
}

/** `at`: the pointer of a context menu; without it the menu is placed beside its opener. */
const menu = signal<{ at?: { x: number; y: number }; label: string; items: MenuItem[]; opener: HTMLElement } | null>(null);

/** Opens a menu from a click on its button (a second click closes it) or from a context menu event. */
export function openMenu(e: MouseEvent, label: string, items: MenuItem[]): void {
  e.preventDefault();
  e.stopPropagation();
  const opener = e.currentTarget as HTMLElement;
  // A keyboard context menu (Shift+F10, the menu key) has no pointer position: it goes beside the element.
  if (e.type === 'contextmenu' && (e.clientX || e.clientY)) menu.value = { at: { x: e.clientX, y: e.clientY }, label, items, opener };
  else menu.value = menu.value?.opener === opener ? null : { label, items, opener };
}

export function Menu(): VNode | null {
  const m = menu.value;
  const list = useRef<HTMLDivElement>(null);
  const buttons = () => [...(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  const onKey = (e: KeyboardEvent) => {
    const items = buttons();
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') items[(at + 1) % items.length]?.focus();
    else if (e.key === 'ArrowUp') items[(Math.max(at, 0) + items.length - 1) % items.length]?.focus();
    else if (e.key === 'Home') items[0]?.focus();
    else if (e.key === 'End') items.at(-1)?.focus();
    else if (e.key !== 'Tab') return;
    e.preventDefault();
    e.stopPropagation();
  };
  useLayoutEffect(() => {
    if (!m) return;
    buttons()[0]?.focus();
    // On the window: a press on a heading takes the focus off the items, and the arrows must still work.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [m]);
  if (!m) return null;
  const close = () => { menu.value = null; };
  // The focused item goes away with the menu: the opener takes the focus before the item acts, which may move it on.
  const choose = (it: MenuItem) => {
    close();
    m.opener.focus();
    it.run();
  };
  return html`<${Popover} key=${m} opener=${m.opener} at=${m.at} role="menu" label=${m.label} cls="menu" onClose=${close}>
    <div class="menu-b" role="presentation" ref=${list} onContextMenu=${(e: MouseEvent) => e.preventDefault()}>
      ${m.items.map((it, i) => {
        const head = it.section && (i === 0 || tx(m.items[i - 1]!.section ?? '') !== tx(it.section)) ? html`<div class="opt-h" role="presentation">${tx(it.section)}</div>` : null;
        return html`${it.divider && html`<div class="opt-line" role="separator"></div>`}${head}<${OptionRow} key=${i} role=${it.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked=${it.checked} cls=${it.danger ? 'danger' : ''} disabled=${it.disabled}
          icon=${it.checked ? IC.check : it.icon} iconCls=${it.checked === false ? 'off' : ''} label=${tx(it.label)} hint=${it.hint} onClick=${() => choose(it)} />`;
      })}
    </div>
  <//>`;
}
