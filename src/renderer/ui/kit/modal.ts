import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useLayoutEffect, useRef } from 'preact/hooks';
import { dismissPopovers, useEscape } from './popover.ts';

/**
 * A dialog over the whole window; the focus returns to where it was once it closes. Named by
 * `label` or by the id of its heading. `sticky`: a press beside it does not close it.
 */
export function Modal({ label, labelledby, describedby, role = 'dialog', cls = '', sticky, onClose, children }: {
  label?: string; labelledby?: string; describedby?: string; role?: 'dialog' | 'alertdialog'; cls?: string; sticky?: boolean; onClose: () => void; children?: ComponentChildren;
}): VNode {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    dismissPopovers();
    const before = document.activeElement as HTMLElement | null;
    // A dialog that picks its own first field does it in its own effect, after this one.
    box.current?.focus();
    return () => { if (before?.isConnected) before.focus(); };
  }, []);
  useEscape(onClose);
  return html`<div class="modal-scrim" onMouseDown=${(e: MouseEvent) => { if (!sticky && e.target === e.currentTarget) onClose(); }}>
    <div class=${`modal ${cls}`} role=${role} aria-modal="true" aria-label=${label} aria-labelledby=${labelledby} aria-describedby=${describedby} tabindex="-1" ref=${box}>${children}</div>
  </div>`;
}
