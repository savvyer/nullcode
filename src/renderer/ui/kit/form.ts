import { html } from 'htm/preact';
import type { ComponentChildren, Ref, VNode } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import type { AppError } from '../../../shared/errors.ts';
import { tx } from '../../i18n.ts';
import { errorText } from '../../logic/errors.ts';
import { I, IC } from './icons.ts';

export function Toggle({ id, on, onChange, label, disabled }: { id: string; on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }): VNode {
  return html`<button id=${id} class="switch" role="switch" aria-label=${label} aria-checked=${!!on} disabled=${!!disabled} onClick=${() => onChange(!on)}></button>`;
}

export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void }): VNode {
  return html`<div class="seg" role="radiogroup" aria-label=${label}>
    ${options.map(([v, text]) => html`<button role="radio" aria-checked=${value === v} class=${'no' + (value === v ? ' on' : '')} onClick=${() => onChange(v)}>${text}</button>`)}
  </div>`;
}

/** An emptied field gives NaN: `onChange` refuses what it cannot take, and the next render puts `value` back. */
export function NumIn({ id, value, onChange, step = 1, min = 0, max }: { id: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number }): VNode {
  return html`<input id=${id} class="num" type="number" min=${min} max=${max} step=${step} value=${value} onChange=${(e: Event) => onChange((e.target as HTMLInputElement).valueAsNumber)} />`;
}

/** `title` replaces the code's generic title when the code is shared by several calls (`network`). */
export function InlineError({ error, title }: { error: AppError | null; title?: string }): VNode | null {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => { ref.current?.scrollIntoView({ block: 'nearest' }); }, [error]);
  if (!error) return null;
  return html`<div class="p-note err" ref=${ref} role="alert">${title ?? tx(errorText(error).title)}${error.message ? `: ${error.message}` : ''}</div>`;
}

export function Field({ id, label, hint, setting, children }: { id: string; label: string; hint?: string; setting?: string; children?: unknown }): VNode {
  return html`<div class="set-row">
    <label class="set-l" for=${id}><span>${label}</span>${setting && html`<code class="set-key">${setting}</code>`}${hint && html`<small>${hint}</small>`}</label>
    <div class="set-c">${children}</div>
  </div>`;
}

/**
 * A search box with `children` (a count, a key hint) at its right end; `cls="bare"` drops the frame,
 * for a dialog's header. Esc stays the dialogs' (useEscape), so the clear button is the input's own.
 */
export function SearchField({ id, label, placeholder, value, onInput, onKeyDown, inputRef, cls = '', children }: {
  id?: string; label: string; placeholder: string; value: string; onInput: (v: string) => void;
  onKeyDown?: (e: KeyboardEvent) => void; inputRef?: Ref<HTMLInputElement>; cls?: string; children?: ComponentChildren;
}): VNode {
  return html`<label class=${`search-f ${cls}`}><${I} d=${IC.search} />
    <input id=${id} ref=${inputRef} type="search" autocomplete="off" spellcheck=${false} aria-label=${label} placeholder=${placeholder} value=${value}
      onInput=${(e: Event) => onInput((e.target as HTMLInputElement).value)} onKeyDown=${onKeyDown} />
    ${children}
  </label>`;
}
