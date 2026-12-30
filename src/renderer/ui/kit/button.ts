import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useState } from 'preact/hooks';
import { call } from '../../bridge.ts';
import { L } from '../../i18n.ts';
import { I, IC } from './icons.ts';

/** Everything else goes to the `<button>` as is. */
interface Rest { cls?: string; children?: ComponentChildren; [attribute: string]: unknown }

/** A button with a frame. `kind`: `primary` is the one thing to do next, `danger` cannot be undone; `quiet` has no frame and one small size. */
export function Button({ kind, small, icon, cls = '', children, ...rest }: Rest & { kind?: 'primary' | 'danger' | 'quiet' | undefined; small?: boolean; icon?: string }): VNode {
  return html`<button ...${rest} class=${kind === 'quiet' ? `quiet ${cls}` : `btn${small ? ' sm' : ''}${kind ? ` ${kind}` : ''} ${cls}`}>${icon && html`<${I} d=${icon} />`}${children}</button>`;
}

/** A frameless button that shows only an icon. `label` names it; `tip` replaces the label in the tooltip. `small`: for toolbars; `mini`: shown only while its row is under the pointer. */
export function IconButton({ icon, label, tip = label, small, mini, cls = '', children, ...rest }: Rest & { icon: string; label: string; tip?: string; small?: boolean; mini?: boolean }): VNode {
  return html`<button ...${rest} class=${`${mini ? 'mini-btn' : 'icon-btn'}${small ? ' sm' : ''} ${cls}`} data-tip=${tip} aria-label=${label}><${I} d=${icon} />${children}</button>`;
}

/**
 * Copies text through the main process (`clipboard.writeText`): the app denies the page
 * every permission but the microphone, so the async clipboard API is refused in the window, and `execCommand('copy')` was not
 * reliable there. Outside Electron (the browser mock) the mock bridge uses the browser clipboard.
 */
export async function copyText(text: string): Promise<boolean> {
  return (await call('clipboard.writeText', { text })).ok;
}

export function CopyButton({ text, label, kind, small, tip }: { text: string; label?: string; kind?: 'quiet'; small?: boolean; tip?: string }): VNode {
  const [state, setState] = useState<'idle' | 'done' | 'fail'>('idle');
  const copy = async () => {
    setState((await copyText(text)) ? 'done' : 'fail');
    setTimeout(() => setState('idle'), 1500);
  };
  const shown = state === 'done' ? L('Скопировано', 'Copied') : state === 'fail' ? L('Не удалось скопировать', 'Copy failed') : (label ?? L('Копировать', 'Copy'));
  return html`<${Button} kind=${kind} small=${small} icon=${state === 'done' ? IC.check : IC.copy} data-tip=${tip} aria-live="polite" onClick=${copy}>${shown}<//>`;
}

/**
 * A button label as wide as the longest of `labels`, whichever is shown: a button whose text
 * changes (Show / Hide) then keeps its width, and so does a grid column it sits in.
 */
export function StableLabel({ text, labels }: { text: string; labels: readonly string[] }): VNode {
  return html`<span class="stable">${labels.map((l) => html`<span class=${l === text ? '' : 'off'} aria-hidden=${l === text ? undefined : 'true'}>${l}</span>`)}</span>`;
}
