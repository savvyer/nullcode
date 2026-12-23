import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { dismissPopovers, useEscape } from './popover.ts';

/** Dialogs on the screen, the topmost last. */
const scrims: HTMLElement[] = [];
export const openDialogs = (): number => scrims.length;

/** Leaves only the topmost dialog to the focus and the pointer; toasts (role=status) are still read out. */
function isolate(root: HTMLElement): void {
  const top = scrims.at(-1);
  for (const el of root.children) if (el instanceof HTMLElement && el.role !== 'status') el.inert = !!top && el !== top;
}

/**
 * A dialog over the whole window; the focus returns to where it was once it closes. Named by
 * `label` or by the id of its heading. `sticky`: a press beside it does not close it. The rest of
 * the window is inert meanwhile, so Tab stays inside.
 */
export function Modal({ label, labelledby, describedby, role = 'dialog', cls = '', sticky, onClose, children }: {
  label?: string; labelledby?: string; describedby?: string; role?: 'dialog' | 'alertdialog'; cls?: string; sticky?: boolean | (() => boolean); onClose: () => void; children?: ComponentChildren;
}): VNode {
  const scrim = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    dismissPopovers();
    const before = document.activeElement as HTMLElement | null;
    // A dialog that picks its own first field does it in its own effect, after this one.
    box.current?.focus();
    const own = scrim.current!;
    const root = own.parentElement!;
    scrims.push(own);
    isolate(root);
    return () => {
      scrims.splice(scrims.indexOf(own), 1);
      isolate(root);
      if (before?.isConnected) before.focus();
    };
  }, []);
  useEscape(onClose);
  const stays = () => (typeof sticky === 'function' ? sticky() : sticky);
  return html`<div class="modal-scrim" ref=${scrim} onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget && !stays()) onClose(); }}>
    <div class=${`modal ${cls}`} role=${role} aria-modal="true" aria-label=${label} aria-labelledby=${labelledby} aria-describedby=${describedby} tabindex="-1" ref=${box}>${children}</div>
  </div>`;
}
