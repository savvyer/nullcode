/** One signal drives the menu overlay: opening one replaces the previous. */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { placeBeside } from '../../logic/place.ts';
import { tx, type Tx } from '../../i18n.ts';
import { IC } from './icons.ts';
import { OptionRow } from './option.ts';
import { Popover, setPlacement } from './popover.ts';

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
  run?: () => void;
  /** Opens beside the item instead: a list to choose from. `close` closes the whole menu. */
  side?: (close: () => void) => VNode;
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

const SIDE_DELAY_MS = 200;

function Side({ item, onEnter, children }: { item: HTMLElement; onEnter: () => void; children?: ComponentChildren }): VNode {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current!;
    const fit = () => {
      const p = placeBeside(item.getBoundingClientRect(), { width: el.offsetWidth, height: el.offsetHeight }, { width: innerWidth, height: innerHeight });
      setPlacement(el, p);
      el.style.maxHeight = `${p.maxHeight}px`;
    };
    // Its list comes later, and shrinks as the user searches.
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    fit();
    return () => ro.disconnect();
  }, [item]);
  return html`<div class="popover beside" ref=${box} onMouseEnter=${onEnter}>${children}</div>`;
}

export function Menu(): VNode | null {
  const m = menu.value;
  const [side, setSide] = useState<{ at: number; item: HTMLElement } | null>(null);
  const wait = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The item the pointer moved on last. A menu that opens under a still pointer keeps its first item: Enter must not choose another. */
  const over = useRef(-1);
  /** The pointer crosses other items on its way into an open list: only one it stays on counts. */
  const hover = (it: MenuItem, at: number, item: HTMLElement) => {
    if (over.current === at) return;
    over.current = at;
    clearTimeout(wait.current);
    if (side?.at === at) return;
    wait.current = setTimeout(() => {
      if (!it.side) item.focus();
      setSide(it.side ? { at, item } : null);
    }, side ? SIDE_DELAY_MS : 0);
  };
  useEffect(() => {
    setSide(null);
    over.current = -1;
    return () => clearTimeout(wait.current);
  }, [m]);
  const list = useRef<HTMLDivElement>(null);
  const buttons = () => [...(list.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])];
  const onKey = (e: KeyboardEvent) => {
    const focused = document.activeElement as HTMLElement | null;
    const beside = focused?.closest('.popover.beside');
    if (beside) {
      // The focus stays in an open menu.
      if (e.key === 'Tab') e.preventDefault();
      // The list has keys of its own; back to the menu only where the arrow would not move a caret.
      if (e.key !== 'ArrowLeft' || (focused instanceof HTMLInputElement && focused.value)) return;
      side?.item.focus();
      setSide(null);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    const items = buttons();
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === 'ArrowDown') items[(at + 1) % items.length]?.focus();
    else if (e.key === 'ArrowUp') items[(Math.max(at, 0) + items.length - 1) % items.length]?.focus();
    else if (e.key === 'Home') items[0]?.focus();
    else if (e.key === 'End') items.at(-1)?.focus();
    else if (e.key === 'ArrowRight' && focused?.dataset['side'] !== undefined) focused.click();
    else if (e.key !== 'Tab') return;
    e.preventDefault();
    e.stopPropagation();
  };
  useLayoutEffect(() => {
    if (!m) return;
    buttons()[0]?.focus();
  }, [m]);
  useLayoutEffect(() => {
    if (!m) return;
    // On the window: a press on a heading takes the focus off the items, and the arrows must still work.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [m, side]);
  if (!m) return null;
  const close = () => { menu.value = null; };
  // The focused item goes away with the menu: the opener takes the focus before the item acts, which may move it on.
  const choose = (it: MenuItem) => {
    close();
    m.opener.focus();
    it.run?.();
  };
  return html`<${Popover} key=${m} opener=${m.opener} at=${m.at} role="menu" label=${m.label} cls="menu" onClose=${close}>
    <div class="menu-b" role="presentation" ref=${list} onContextMenu=${(e: MouseEvent) => e.preventDefault()}>
      ${m.items.map((it, i) => {
        const head = it.section && (i === 0 || tx(m.items[i - 1]!.section ?? '') !== tx(it.section)) ? html`<div class="opt-h" role="presentation">${tx(it.section)}</div>` : null;
        return html`${it.divider && html`<div class="opt-line" role="separator"></div>`}${head}<${OptionRow} key=${i} role=${it.checked === undefined ? 'menuitem' : 'menuitemradio'} aria-checked=${it.checked} cls=${it.danger ? 'danger' : ''} disabled=${it.disabled}
          icon=${it.checked ? IC.check : it.icon} iconCls=${it.checked === false ? 'off' : ''} label=${tx(it.label)} hint=${it.hint} more=${!!it.side} data-side=${it.side && ''} aria-haspopup=${it.side && 'dialog'} aria-expanded=${it.side && side?.at === i} on=${side?.at === i}
          onMouseMove=${(e: MouseEvent) => hover(it, i, e.currentTarget as HTMLElement)}
          onClick=${(e: MouseEvent) => (it.side ? setSide({ at: i, item: e.currentTarget as HTMLElement }) : choose(it))} />`;
      })}
    </div>
    ${side && m.items[side.at]?.side && html`<${Side} key=${side.at} item=${side.item} onEnter=${() => {
      clearTimeout(wait.current);
      over.current = -1;
    }}>${m.items[side.at]!.side!(() => {
      close();
      m.opener.focus();
    })}<//>`}
  <//>`;
}
