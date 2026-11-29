/**
 * Overlays: the settings dialog (⌘,), session search (⌘K), the project trust question, the
 * confirmation of destructive actions and toasts.
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ProjectInfo, SearchHit } from '../../shared/api.ts';
import { call } from '../bridge.ts';
import { reg, sorted, svc } from '../ctx.ts';
import { L, locale, tx } from '../i18n.ts';
import { errorText } from '../logic/errors.ts';
import { baseOf, fmtWhen } from '../logic/format.ts';
import { I, IC } from './icons.ts';
import { searchOpen, settingsOpen, toast, toasts } from './state.ts';

/** Esc closes a dialog before any other Esc handler (capture phase). */
function useEscape(open: boolean, close: () => void) {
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

export function SettingsModal(): VNode | null {
  const box = useRef<HTMLDivElement>(null);
  const open = settingsOpen.value !== null;
  const close = () => { settingsOpen.value = null; };
  useLayoutEffect(() => { if (open) box.current?.focus(); }, [open]);
  useEscape(open, close);
  if (!open) return null;
  const secs = sorted(reg('ui.settings'));
  const cur = secs.find(([k]) => k === settingsOpen.value) ?? secs[0];
  return html`<div class="modal-scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}>
    <div class="modal settings" role="dialog" aria-modal="true" aria-label=${L('Настройки', 'Settings')} tabindex="-1" ref=${box}>
      <div class="set-head"><b>${L('Настройки', 'Settings')}</b><span class="grow"></span>
        <button class="icon-btn" aria-label=${L('Закрыть', 'Close')} title=${L('Закрыть (Esc)', 'Close (Esc)')} onClick=${close}><${I} d=${IC.x} /></button></div>
      <div class="set-body">
        <nav class="set-nav" aria-label=${L('Разделы настроек', 'Settings sections')}>
          ${secs.map(([k, sec]) => html`<button key=${k} class=${cur && cur[0] === k ? 'on' : ''} aria-current=${cur && cur[0] === k ? 'page' : null} onClick=${() => { settingsOpen.value = k; }}>${tx(sec.label)}</button>`)}
        </nav>
        <div class="set-main">${cur && html`<h3>${tx(cur[1].label)}</h3><${cur[1].component} key=${cur[0]} />`}</div>
      </div>
    </div>
  </div>`;
}

/**
 * Highlights every case-insensitive occurrence of the query.
 * @param text Text to show.
 * @param q Query.
 * @returns Text and `<mark>` nodes.
 */
export function mark(text: string, q: string): ComponentChildren {
  const needle = q.trim().toLowerCase();
  if (!needle) return text;
  const out: ComponentChildren[] = [];
  const lower = text.toLowerCase();
  let at = 0;
  for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, at)) {
    out.push(text.slice(at, i), html`<mark>${text.slice(i, i + needle.length)}</mark>`);
    at = i + needle.length;
  }
  out.push(text.slice(at));
  return out;
}

export function SearchModal(): VNode | null {
  const sessions = svc('sessions');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState(0);
  const [hits, setHits] = useState<SearchHit[] | null>(null);
  const inp = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const open = searchOpen.value;
  const close = () => { searchOpen.value = false; };
  useLayoutEffect(() => {
    if (!open) return;
    setQ('');
    setSel(0);
    setHits(null);
    inp.current?.focus();
  }, [open]);
  useEffect(() => {
    if (!open || !q.trim()) {
      setHits(null);
      return;
    }
    let live = true;
    const timer = setTimeout(() => {
      void call('sessions.search', { query: q.trim(), limit: 50 }).then((r) => { if (live) setHits(r.ok ? r.value : []); });
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, open]);
  useEffect(() => { listRef.current?.querySelector('.m-item.on')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  useEscape(open, close);
  if (!open || !sessions) return null;
  const all = sessions.list.value;
  const byId = sessions.byId.value;
  const results: Array<{ id: string; snippet: string | null }> = q.trim()
    ? (hits ?? []).filter((h) => byId.has(h.sessionId)).map((h) => ({ id: h.sessionId, snippet: h.field === 'text' ? h.snippet : null }))
    : all.filter((x) => x.persisted).slice().sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 30).map((x) => ({ id: x.id, snippet: null }));
  const go = (id: string) => {
    sessions.select(id);
    close();
  };
  function onKey(e: KeyboardEvent) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length) setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length);
    } else if (e.key === 'Enter' && results[sel]) {
      e.preventDefault();
      go(results[sel]!.id);
    }
  }
  const now = Date.now();
  return html`<div class="modal-scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget) close(); }}>
    <div class="modal" role="dialog" aria-modal="true" aria-label=${L('Поиск по сессиям', 'Search sessions')}>
      <div class="m-search"><${I} d=${IC.search} />
        <input id="session-search" ref=${inp} placeholder=${L('Искать в сессиях', 'Search sessions')} aria-label=${L('Искать в сессиях', 'Search sessions')}
          value=${q} onInput=${(e: Event) => { setQ((e.target as HTMLInputElement).value); setSel(0); }} onKeyDown=${onKey} />
        <kbd>Esc</kbd></div>
      <div class="m-list" role="listbox" ref=${listRef}>
        ${!q.trim() && results.length > 0 && html`<div class="pop-h">${L('Недавние', 'Recent')}</div>`}
        ${results.map((r, i) => {
          const x = byId.get(r.id)!;
          const parent = x.parentId ? sessions.title(x.parentId) : null;
          return html`<button key=${r.id} role="option" aria-selected=${i === sel} class=${'m-item' + (i === sel ? ' on' : '')}
              onMouseMove=${() => { if (i !== sel) setSel(i); }} onClick=${() => go(r.id)}>
            <${I} d=${x.kind === 'chat' ? IC.chat : IC.chat} />
            <div class="m-main"><div class="m-title">${mark(sessions.title(r.id), q)}</div>
              ${parent && html`<div class="m-from">↳ ${L('от', 'from')} «${parent}»</div>`}
              ${r.snippet && html`<div class="m-snip">${mark(r.snippet, q)}</div>`}</div>
            <span class="m-meta">${x.kind === 'chat' ? L('просто чат', 'just chat') : baseOf(x.project)} · ${fmtWhen(x.modifiedAt, now, locale.value)}</span>
          </button>`;
        })}
        ${results.length === 0 && (hits !== null || !q.trim()) && html`<div class="m-empty">${q.trim() ? L('Ничего не найдено', 'Nothing found') : L('Сессий пока нет', 'No sessions yet')}</div>`}
      </div>
    </div>
  </div>`;
}

/** A project waiting for the trust decision. */
export const trustAsk = signal<ProjectInfo | null>(null);

export function TrustModal(): VNode | null {
  const p = trustAsk.value;
  const sessions = svc('sessions');
  const [busy, setBusy] = useState(false);
  useEscape(!!p, () => { trustAsk.value = null; });
  if (!p) return null;
  async function answer(trusted: boolean) {
    if (!p) return;
    setBusy(true);
    const r = await call('projects.setTrust', { path: p.path, trusted });
    setBusy(false);
    trustAsk.value = null;
    if (!r.ok) toast(r.error);
    await sessions?.refresh();
  }
  return html`<div class="modal-scrim">
    <div class="modal trust" role="alertdialog" aria-modal="true" aria-labelledby="trust-h">
      <div class="trust-b">
        <h3 id="trust-h"><${I} d=${IC.shield} />${L('Доверять настройкам проекта?', 'Trust the project settings?')}</h3>
        <p>${L('В папке ', 'The folder ')}<b>${p.name}</b>${L(' есть каталог ', ' has a ')}<code>.pi/</code>${L(': команды, навыки, расширения и настройки проекта. pi загрузит их, только если вы доверяете проекту. Расширения выполняют код на вашем компьютере.', ' directory: project commands, skills, extensions and settings. pi loads them only if you trust the project. Extensions run code on your computer.')}</p>
        <p class="p-note">${p.path}</p>
        <div class="row"><button class="btn primary" disabled=${busy} onClick=${() => void answer(true)}>${L('Да, доверять', 'Yes, trust')}</button><button class="btn" disabled=${busy} onClick=${() => void answer(false)}>${L('Нет', 'No')}</button></div>
      </div>
    </div>
  </div>`;
}

/** A destructive action waiting for confirmation. */
export const confirmAsk = signal<{ title: string; text: string; ok: string; run: () => Promise<unknown> } | null>(null);

export function ConfirmModal(): VNode | null {
  const c = confirmAsk.value;
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const close = () => { confirmAsk.value = null; };
  useLayoutEffect(() => { if (c) cancel.current?.focus(); }, [c]);
  useEscape(!!c, close);
  if (!c) return null;
  async function ok() {
    if (!c) return;
    setBusy(true);
    try {
      await c.run();
    } finally {
      setBusy(false);
      close();
    }
  }
  return html`<div class="modal-scrim" onMouseDown=${(e: MouseEvent) => { if (e.target === e.currentTarget && !busy) close(); }}>
    <div class="modal trust confirm" role="alertdialog" aria-modal="true" aria-labelledby="confirm-h" aria-describedby="confirm-t">
      <div class="trust-b">
        <h3 id="confirm-h">${c.title}</h3>
        <p id="confirm-t">${c.text}</p>
        <div class="row"><button class="btn danger" disabled=${busy} onClick=${() => void ok()}>${c.ok}</button><button class="btn" ref=${cancel} disabled=${busy} onClick=${close}>${L('Отмена', 'Cancel')}</button></div>
      </div>
    </div>
  </div>`;
}

export function Toasts(): VNode | null {
  const list = toasts.value;
  if (!list.length) return null;
  return html`<div class="toasts" role="status">${list.map((t) => html`<div key=${t.id} class="toast">${typeof t.text === 'string' ? t.text : html`<b>${tx(errorText(t.text).title)}</b> <span class="muted">${t.text.message}</span>`}</div>`)}</div>`;
}
