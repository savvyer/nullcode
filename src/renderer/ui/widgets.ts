/**
 * Small shared components: pickers, segmented choices, switches, number fields, settings rows, status icons, diff
 * lines, the panel resizer, and clipboard copy.
 */
import type { Signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { call } from '../bridge.ts';
import { L } from '../i18n.ts';
import type { DiffLine } from '../logic/diff.ts';
import type { ToolStatus } from '../logic/transcript.ts';
import { I, IC } from './icons.ts';

/** Option of `Pick`: `[value, label]`, or a group `[groupLabel, options, true]`. */
export type PickOption = [string, string] | [string, Array<[string, string]>, true];

/**
 * A borderless select styled as text with a chevron (composer pickers).
 * @param props Label (tooltip and aria), current value and text, options, change handler.
 */
export function Pick({ id, label, value, text, icon, options, onChange, title }: { id: string; label: string; value: string; text: string; icon?: string; options: PickOption[]; onChange: (v: string) => void; title?: string }): VNode {
  return html`<label class="pick" title=${title ?? label}>
    ${icon && html`<${I} d=${icon} />`}<span class="pick-t">${text}</span><${I} d=${IC.chevDown} cls="chev" />
    <select id=${id} aria-label=${label} value=${value} onChange=${(e: Event) => onChange((e.target as HTMLSelectElement).value)}>
      ${options.map((o) => (o.length === 3 ? html`<optgroup label=${o[0]}>${o[1].map(([v, l]) => html`<option value=${v}>${l}</option>`)}</optgroup>` : html`<option value=${o[0]}>${o[1]}</option>`))}
    </select>
  </label>`;
}

/** A switch button. */
export function Toggle({ id, on, onChange, label, disabled }: { id: string; on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }): VNode {
  return html`<button id=${id} class="switch" role="switch" aria-label=${label} aria-checked=${!!on} disabled=${!!disabled} onClick=${() => onChange(!on)}></button>`;
}

/** A segmented single choice (radiogroup). */
export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void }): VNode {
  return html`<div class="seg" role="radiogroup" aria-label=${label}>
    ${options.map(([v, text]) => html`<button role="radio" aria-checked=${value === v} class=${'no' + (value === v ? ' on' : '')} onClick=${() => onChange(v)}>${text}</button>`)}
  </div>`;
}

/** A non-negative integer field that commits on change. */
export function NumIn({ id, value, onChange, step = 1, min = 0, max }: { id: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number }): VNode {
  return html`<input id=${id} class="num" type="number" min=${min} max=${max} step=${step} value=${value} onChange=${(e: Event) => onChange(Math.min(max ?? Infinity, Math.max(min, Math.round(Number((e.target as HTMLInputElement).value)) || 0)))} />`;
}

/** A settings row: label with the setting key in small text and a hint, control on the right. */
export function Field({ id, label, hint, setting, children }: { id: string; label: string; hint?: string; setting?: string; children?: unknown }): VNode {
  return html`<div class="set-row">
    <label class="set-l" for=${id}><span>${label}</span>${setting && html`<code class="set-key">${setting}</code>`}${hint && html`<small>${hint}</small>`}</label>
    <div class="set-c">${children}</div>
  </div>`;
}

/** Status icon of a tool card. */
export function Status({ st }: { st: ToolStatus }): VNode {
  if (st === 'running' || st === 'pending') return html`<span class="spin"></span>`;
  if (st === 'done') return html`<${I} d=${IC.check} />`;
  return html`<${I} d=${IC.x} />`;
}

/** Diff lines with add/remove backgrounds. */
export function DiffText({ lines }: { lines: DiffLine[] }): VNode {
  return html`${lines.map((l, i) => html`<span key=${i} class=${'dl ' + l.kind}>${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'ctx' ? ' ' : ''}${l.text || (l.kind === 'hunk' ? '' : ' ')}</span>`)}`;
}

/** Width limits of a resizable panel. */
export interface WidthLimits { def: number; min: number; max: number }

/**
 * Drag handle for a panel edge: pointer drag, arrow keys (±16px), Home or double-click resets.
 * The width signal persists itself (src/renderer/ui/state.ts).
 * @param props `side`: `r` for the sidebar's right edge, `l` for the panel's left edge.
 */
export function Resizer({ side, sig, lim, label }: { side: 'r' | 'l'; sig: Signal<number>; lim: WidthLimits; label: string }): VNode {
  const [active, setActive] = useState(false);
  const clamp = (v: number) => Math.round(Math.min(lim.max, Math.max(lim.min, v)));
  const commit = (v: number) => {
    sig.value = clamp(v);
  };
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = sig.value;
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    setActive(true);
    document.body.classList.add('resizing');
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - x0;
      sig.value = clamp(side === 'r' ? w0 + dx : w0 - dx);
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      setActive(false);
      document.body.classList.remove('resizing');
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  }
  function key(e: KeyboardEvent) {
    const grow = side === 'r' ? 'ArrowRight' : 'ArrowLeft';
    const shrink = side === 'r' ? 'ArrowLeft' : 'ArrowRight';
    if (e.key === grow) commit(sig.value + 16);
    else if (e.key === shrink) commit(sig.value - 16);
    else if (e.key === 'Home') commit(lim.def);
    else return;
    e.preventDefault();
  }
  return html`<div class=${'resizer ' + side + (active ? ' active' : '')} role="separator" aria-orientation="vertical" tabindex="0"
    aria-label=${label} aria-valuenow=${sig.value} aria-valuemin=${lim.min} aria-valuemax=${lim.max} title=${label}
    onPointerDown=${down} onKeyDown=${key} onDblClick=${() => commit(lim.def)}></div>`;
}

/**
 * Copies text through the main process (`clipboard.writeText`): the app denies every permission
 * request, so the async clipboard API is refused in the window, and `execCommand('copy')` was not
 * reliable there. Outside Electron (the browser mock) the mock bridge uses the browser clipboard.
 * @param text Text to copy.
 * @returns Whether it was copied.
 */
export async function copyText(text: string): Promise<boolean> {
  return (await call('clipboard.writeText', { text })).ok;
}

/** A button that copies `text` and confirms for 1.5 s. */
export function CopyButton({ text, label, cls = 'msg-act', title }: { text: string; label?: string; cls?: string; title?: string }): VNode {
  const [state, setState] = useState<'idle' | 'done' | 'fail'>('idle');
  const copy = async () => {
    setState((await copyText(text)) ? 'done' : 'fail');
    setTimeout(() => setState('idle'), 1500);
  };
  const shown = state === 'done' ? L('Скопировано', 'Copied') : state === 'fail' ? L('Не удалось скопировать', 'Copy failed') : (label ?? L('Копировать', 'Copy'));
  return html`<button class=${cls} title=${title ?? shown} aria-live="polite" onClick=${copy}><${I} d=${state === 'done' ? IC.check : IC.copy} />${shown}</button>`;
}
