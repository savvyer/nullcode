import type { Signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { call } from '../bridge.ts';
import { L, tx } from '../i18n.ts';
import type { AppError } from '../../shared/errors.ts';
import { errorText } from '../logic/errors.ts';
import type { DiffLine } from '../logic/diff.ts';
import type { ToolStatus } from '../logic/transcript.ts';
import { I, IC } from './icons.ts';

/** How close to the end, in pixels, scrolling down has to come to follow the growth again. */
const REATTACH = 24;

/**
 * A ref that keeps a scrolling element at the bottom while its content grows, until the user
 * scrolls up, however little; scrolling back down to the end resumes it. Only while `follow`
 * holds: an element that stopped growing opens at its top. A change in `reset` attaches anew, at the bottom.
 */
export function useStickToBottom(follow: boolean, ...reset: unknown[]): (el: HTMLElement | null) => void {
  const following = useRef(follow);
  following.current = follow;
  const detach = useRef<(() => void) | null>(null);
  return useCallback((el: HTMLElement | null) => {
    detach.current?.();
    detach.current = null;
    if (!el) return;
    let stick = true;
    let last = 0;
    const track = () => {
      const top = el.scrollTop;
      const gap = el.scrollHeight - top - el.clientHeight;
      // Content that shrinks also moves the position up, but leaves it at the end.
      if (gap < 1 || (top > last && gap < REATTACH)) stick = true;
      else if (top < last) stick = false;
      last = top;
    };
    const toEnd = () => {
      el.scrollTop = el.scrollHeight;
      last = el.scrollTop;
    };
    const mo = new MutationObserver(() => {
      // The user may have scrolled since the last scroll event, which comes only once per frame.
      track();
      if (stick && following.current) toEnd();
    });
    el.addEventListener('scroll', track);
    mo.observe(el, { childList: true, subtree: true, characterData: true });
    if (following.current) toEnd();
    detach.current = () => {
      mo.disconnect();
      el.removeEventListener('scroll', track);
    };
  }, reset);
}

/** Esc closes a dialog before any other Esc handler (capture phase). */
export function useEscape(open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
}

/** A cut name shows at least this much; with less, the row takes its next step. */
const NAME_MIN = 56;

/**
 * Keeps a row of controls on one line: `data-fit` is the first step that fits, and a control's
 * `data-shrink` says what it gives up at each (styles.css, .c-below). Measured, not a container
 * query, because the names in the row have any length.
 */
export function useFitRow(): (row: HTMLElement | null) => void {
  const detach = useRef<(() => void) | null>(null);
  return useCallback((row: HTMLElement | null) => {
    detach.current?.();
    detach.current = null;
    if (!row) return;
    /** Whether the controls fit at this step. */
    const step = (n: number) => {
      row.dataset['fit'] = String(n);
      return (row.lastElementChild?.getBoundingClientRect().right ?? 0) <= row.getBoundingClientRect().right + 0.5;
    };
    const fit = () => {
      if (step(0) || step(1)) return;
      // Its own floor for each control, so that a short name stays whole while a long one is cut.
      const floors = [...row.querySelectorAll<HTMLElement>('[data-shrink^="name"]')].map((el) => {
        const name = el.querySelector('.pick-t')?.clientWidth ?? 0;
        return [el, Math.ceil(el.getBoundingClientRect().width - Math.max(0, name - NAME_MIN))] as const;
      });
      for (const [el, floor] of floors) el.style.setProperty('--fit-min', `${floor}px`);
      if (!step(2)) step(3);
    };
    const ro = new ResizeObserver(fit);
    ro.observe(row);
    // The controls re-render on their own, without the composer. A popover in the row takes none of its width.
    const mo = new MutationObserver((records) => {
      if (records.some(({ target: t }) => !(t instanceof Element ? t : t.parentElement)?.closest('.mp-pop'))) fit();
    });
    mo.observe(row, { childList: true, subtree: true, characterData: true });
    detach.current = () => {
      ro.disconnect();
      mo.disconnect();
    };
  }, []);
}

/** An on/off choice as a borderless button of the composer row; `locked`: shown, but not the user's to change. */
export function PickToggle({ on, label, icon, title, locked, onChange }: { on: boolean; label: string; icon: string; title: string; locked?: boolean; onChange: (v: boolean) => void }): VNode {
  const state = on ? L('включён', 'on') : L('выключен', 'off');
  // aria-disabled, not disabled: the tooltip and focus still tell why it is locked.
  return html`<button class=${'pick wt' + (locked ? ' static' : '')} data-shrink="label" aria-label=${label} aria-pressed=${on} aria-disabled=${!!locked} title=${`${label}: ${state}\n${title}`}
    onClick=${() => { if (!locked) onChange(!on); }}><${I} d=${icon} /><span>${label}</span></button>`;
}

/** Option of `Pick`: `[value, label]`, or a group `[groupLabel, options, true]`. */
export type PickOption = [string, string] | [string, Array<[string, string]>, true];

export function Pick({ id, label, value, text, icon, options, onChange, title }: { id: string; label: string; value: string; text: string; icon?: string; options: PickOption[]; onChange: (v: string) => void; title?: string }): VNode {
  return html`<label class="pick" data-shrink="name-icon" title=${title ?? label}>
    ${icon && html`<${I} d=${icon} />`}<span class="pick-t">${text}</span><${I} d=${IC.chevDown} cls="chev" />
    <select id=${id} aria-label=${label} value=${value} onChange=${(e: Event) => onChange((e.target as HTMLSelectElement).value)}>
      ${options.map((o) => (o.length === 3 ? html`<optgroup label=${o[0]}>${o[1].map(([v, l]) => html`<option value=${v}>${l}</option>`)}</optgroup>` : html`<option value=${o[0]}>${o[1]}</option>`))}
    </select>
  </label>`;
}

export function Toggle({ id, on, onChange, label, disabled }: { id: string; on: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }): VNode {
  return html`<button id=${id} class="switch" role="switch" aria-label=${label} aria-checked=${!!on} disabled=${!!disabled} onClick=${() => onChange(!on)}></button>`;
}

export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void }): VNode {
  return html`<div class="seg" role="radiogroup" aria-label=${label}>
    ${options.map(([v, text]) => html`<button role="radio" aria-checked=${value === v} class=${'no' + (value === v ? ' on' : '')} onClick=${() => onChange(v)}>${text}</button>`)}
  </div>`;
}

export function NumIn({ id, value, onChange, step = 1, min = 0, max }: { id: string; value: number; onChange: (v: number) => void; step?: number; min?: number; max?: number }): VNode {
  return html`<input id=${id} class="num" type="number" min=${min} max=${max} step=${step} value=${value} onChange=${(e: Event) => onChange(Math.min(max ?? Infinity, Math.max(min, Math.round(Number((e.target as HTMLInputElement).value)) || 0)))} />`;
}

/** `title` replaces the code's generic title when the code is shared by several calls (`network`). */
export function InlineError({ error, title }: { error: AppError | null; title?: string }): VNode | null {
  if (!error) return null;
  return html`<div class="p-note err">${title ?? tx(errorText(error).title)}${error.message ? `: ${error.message}` : ''}</div>`;
}

/**
 * A button label as wide as the longest of `labels`, whichever is shown: a button whose text
 * changes (Show / Hide) then keeps its width, and so does a grid column it sits in.
 */
export function StableLabel({ text, labels }: { text: string; labels: readonly string[] }): VNode {
  return html`<span class="stable">${labels.map((l) => html`<span class=${l === text ? '' : 'off'} aria-hidden=${l === text ? undefined : 'true'}>${l}</span>`)}</span>`;
}

export function Field({ id, label, hint, setting, children }: { id: string; label: string; hint?: string; setting?: string; children?: unknown }): VNode {
  return html`<div class="set-row">
    <label class="set-l" for=${id}><span>${label}</span>${setting && html`<code class="set-key">${setting}</code>`}${hint && html`<small>${hint}</small>`}</label>
    <div class="set-c">${children}</div>
  </div>`;
}

export function Status({ st }: { st: ToolStatus }): VNode {
  if (st === 'running' || st === 'pending') return html`<span class="spin"></span>`;
  if (st === 'done') return html`<${I} d=${IC.check} />`;
  return html`<${I} d=${IC.x} />`;
}

export function DiffText({ lines }: { lines: DiffLine[] }): VNode {
  return html`${lines.map((l, i) => html`<span key=${i} class=${'dl ' + l.kind}>${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : l.kind === 'ctx' ? ' ' : ''}${l.text || (l.kind === 'hunk' ? '' : ' ')}</span>`)}`;
}

export interface WidthLimits { def: number; min: number; max: number }

/** The width signal persists itself (src/renderer/ui/state.ts). `side`: `r` for the sidebar's right edge, `l` for the panel's left edge. */
export function Resizer({ side, sig, lim, label }: { side: 'r' | 'l'; sig: Signal<number>; lim: WidthLimits; label: string }): VNode {
  const [active, setActive] = useState(false);
  const clamp = (v: number) => Math.round(Math.min(lim.max, Math.max(lim.min, v)));
  const commit = (v: number) => {
    sig.value = clamp(v);
  };
  // The layout may show less than the signal holds, to leave the chat its minimum width.
  const shown = (el: HTMLElement) => el.parentElement!.offsetWidth;
  function down(e: PointerEvent) {
    if (e.button !== 0) return;
    e.preventDefault();
    const x0 = e.clientX;
    const el = e.currentTarget as HTMLElement;
    const w0 = shown(el);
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
    const w = shown(e.currentTarget as HTMLElement);
    if (e.key === grow) commit(w + 16);
    else if (e.key === shrink) commit(w - 16);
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
 */
export async function copyText(text: string): Promise<boolean> {
  return (await call('clipboard.writeText', { text })).ok;
}

export function CopyButton({ text, label, cls = 'msg-act', title }: { text: string; label?: string; cls?: string; title?: string }): VNode {
  const [state, setState] = useState<'idle' | 'done' | 'fail'>('idle');
  const copy = async () => {
    setState((await copyText(text)) ? 'done' : 'fail');
    setTimeout(() => setState('idle'), 1500);
  };
  const shown = state === 'done' ? L('Скопировано', 'Copied') : state === 'fail' ? L('Не удалось скопировать', 'Copy failed') : (label ?? L('Копировать', 'Copy'));
  return html`<button class=${cls} title=${title ?? shown} aria-live="polite" onClick=${copy}><${I} d=${state === 'done' ? IC.check : IC.copy} />${shown}</button>`;
}
