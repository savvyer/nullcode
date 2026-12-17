import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { I } from './icons.ts';

/** A row of a menu or a list: icon, label, `children`, and `hint` at the right. `on`: the active row. Everything else goes to the `<button>` as is. */
export function OptionRow({ icon, iconCls, label, hint, mono, on, cls = '', children, ...rest }: {
  icon?: string | undefined; iconCls?: string; label?: string; hint?: string | undefined; mono?: boolean; on?: boolean; cls?: string; children?: ComponentChildren; [attribute: string]: unknown;
}): VNode {
  return html`<button ...${rest} class=${`opt${on ? ' on' : ''} ${cls}`}>${icon && html`<${I} d=${icon} cls=${iconCls} />`}${label !== undefined && html`<span class="opt-l">${label}</span>`}${children}${hint && html`<span class=${`opt-d${mono ? ' mono' : ''}`}>${hint}</span>`}</button>`;
}
