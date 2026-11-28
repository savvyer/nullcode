/**
 * A popup menu at a point (right click or a "…" button) and a confirmation dialog for destructive
 * actions. Both are overlays driven by one signal each; opening one replaces the previous.
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { L, tx, type Tx } from '../i18n.ts';
import { I } from './icons.ts';

export interface MenuItem {
  label: Tx;
  icon: string;
  danger?: boolean;
  run: () => void;
}

/** The open menu: viewport point of its top-left corner (clamped on screen) and its items. */
export const menu = signal<{ x: number; y: number; label: string; items: MenuItem[] } | null>(null);

/**
 * Opens a menu under a "…" button, or at the pointer of a right click.
 * @param e The click or contextmenu event.
 * @param label Accessible name of the menu.
 * @param items Menu items.
 */
export function openMenu(e: MouseEvent, label: string, items: MenuItem[]): void {
  e.preventDefault();
  e.stopPropagation();
  if (e.type === 'contextmenu') {
    menu.value = { x: e.clientX, y: e.clientY, label, items };
    return;
  }
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  menu.value = { x: r.left, y: r.bottom + 4, label, items };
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
      if (e.key === 'Escape') close();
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
    ${m.items.map((it, i) => html`<button key=${i} role="menuitem" class=${it.danger ? 'danger' : ''} onClick=${() => { menu.value = null; it.run(); }}><${I} d=${it.icon} />${tx(it.label)}</button>`)}
  </div>`;
}

/** A destructive action waiting for confirmation. */
export const confirmAsk = signal<{ title: string; text: string; ok: string; run: () => Promise<unknown> } | null>(null);

export function ConfirmModal(): VNode | null {
  const c = confirmAsk.value;
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => { if (c) cancel.current?.focus(); }, [c]);
  useEffect(() => {
    if (!c) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      confirmAsk.value = null;
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [c]);
  if (!c) return null;
  async function ok() {
    if (!c) return;
    setBusy(true);
    try {
      await c.run();
    } finally {
      setBusy(false);
      confirmAsk.value = null;
    }
  }
  return html`<div class="modal-scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget && !busy) confirmAsk.value = null; }}>
    <div class="modal trust confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-h" aria-describedby="confirm-t">
      <div class="trust-b">
        <h3 id="confirm-h">${c.title}</h3>
        <p id="confirm-t">${c.text}</p>
        <div class="row"><button class="btn danger" disabled=${busy} onClick=${() => void ok()}>${c.ok}</button><button class="btn" ref=${cancel} disabled=${busy} onClick=${() => { confirmAsk.value = null; }}>${L('Отмена', 'Cancel')}</button></div>
      </div>
    </div>
  </div>`;
}
