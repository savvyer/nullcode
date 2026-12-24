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
import { Button, I, IC, IconButton, Modal, OptionRow, SearchField } from './kit/index.ts';
import { searchOpen, settingsOpen, toast, toasts } from './state.ts';

/** JSON in Settings that only its own Save or Import keeps. */
const unsavedJson = () => !!document.querySelector('.modal.settings [data-unsaved="true"]');

/** Opens a section of Settings, or closes it (null); asks first when that would drop JSON the user typed. */
export function goInSettings(section: string | null): void {
  const go = () => { settingsOpen.value = section; };
  if (!unsavedJson()) return go();
  confirmAsk.value = {
    title: L('Отбросить несохранённый JSON?', 'Discard the unsaved JSON?'),
    text: L('То, что вы ввели, не сохранено.', 'What you typed is not saved.'),
    ok: L('Отбросить', 'Discard'),
    run: async () => go(),
  };
}

export function SettingsModal(): VNode | null {
  const open = settingsOpen.value !== null;
  const close = () => goInSettings(null);
  if (!open) return null;
  const secs = sorted(reg('ui.settings'));
  const cur = secs.find(([k]) => k === settingsOpen.value) ?? secs[0];
  return html`<${Modal} cls="settings" label=${L('Настройки', 'Settings')} sticky=${unsavedJson} onClose=${close}>
    <div class="set-head"><b>${L('Настройки', 'Settings')}</b><span class="grow"></span>
      <${IconButton} icon=${IC.x} label=${L('Закрыть', 'Close')} tip=${L('Закрыть (Esc)', 'Close (Esc)')} onClick=${close} /></div>
    <div class="set-body">
      <nav class="set-nav" aria-label=${L('Разделы настроек', 'Settings sections')}>
        ${secs.map(([k, sec]) => html`<${OptionRow} key=${k} on=${cur?.[0] === k} aria-current=${cur?.[0] === k ? 'page' : null} label=${tx(sec.label)} onClick=${() => { if (k !== cur?.[0]) goInSettings(k); }} />`)}
      </nav>
      <div class="set-main">${cur && html`<h3>${tx(cur[1].label)}</h3><${cur[1].component} key=${cur[0]} />`}</div>
    </div>
  <//>`;
}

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
  const [hits, setHits] = useState<{ query: string; list: SearchHit[] } | null>(null);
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
    const query = q.trim();
    const timer = setTimeout(() => {
      void call('sessions.search', { query, limit: 50 }).then((r) => { if (live) setHits({ query, list: r.ok ? r.value : [] }); });
    }, 120);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [q, open]);
  useEffect(() => { listRef.current?.querySelector('.m-item.on')?.scrollIntoView({ block: 'nearest' }); }, [sel]);
  if (!open) return null;
  const all = sessions.list.value;
  const byId = sessions.byId.value;
  const results: Array<{ id: string; snippet: string | null }> = q.trim()
    ? (hits?.list ?? []).filter((h) => byId.has(h.sessionId)).map((h) => ({ id: h.sessionId, snippet: h.field === 'text' ? h.snippet : null }))
    : all.filter((x) => x.persisted).slice().sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt)).slice(0, 30).map((x) => ({ id: x.id, snippet: null }));
  const go = (id: string) => {
    sessions.select(id);
    close();
  };
  function onKey(e: KeyboardEvent) {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (results.length) setSel((i) => (i + (e.key === 'ArrowDown' ? 1 : results.length - 1)) % results.length);
    } else if (e.key === 'Enter' && results[sel]) {
      e.preventDefault();
      // The list still shows the previous query's hits.
      if (q.trim() && hits?.query !== q.trim()) return;
      go(results[sel]!.id);
    }
  }
  const now = Date.now();
  return html`<${Modal} label=${L('Поиск по сессиям', 'Search sessions')} onClose=${close}>
    <${SearchField} cls="bare" id="session-search" inputRef=${inp} placeholder=${L('Искать в сессиях', 'Search sessions')} label=${L('Искать в сессиях', 'Search sessions')}
      value=${q} onInput=${(v: string) => { setQ(v); setSel(0); }} onKeyDown=${onKey}><kbd>Esc</kbd><//>
    <div class="m-list" role="listbox" ref=${listRef}>
      ${!q.trim() && results.length > 0 && html`<div class="opt-h">${L('Недавние', 'Recent')}</div>`}
      ${results.map((r, i) => {
        const x = byId.get(r.id)!;
        const parent = x.parentId ? sessions.title(x.parentId) : null;
        return html`<${OptionRow} key=${r.id} role="option" aria-selected=${i === sel} cls="m-item" on=${i === sel} icon=${IC.chat}
            onMouseMove=${() => { if (i !== sel) setSel(i); }} onClick=${() => go(r.id)}>
          <div class="m-main"><div class="m-title">${mark(sessions.title(r.id), q)}</div>
            ${parent && html`<div class="m-from">↳ ${L('от', 'from')} «${parent}»</div>`}
            ${r.snippet && html`<div class="m-snip">${mark(r.snippet, q)}</div>`}</div>
          <span class="m-meta">${x.kind === 'nofolder' ? L('без папки', 'no folder') : baseOf(x.project)} · ${fmtWhen(x.modifiedAt, now, locale.value)}</span>
        <//>`;
      })}
      ${results.length === 0 && (hits !== null || !q.trim()) && html`<div class="m-empty">${q.trim() ? L('Ничего не найдено', 'Nothing found') : L('Сессий пока нет', 'No sessions yet')}</div>`}
    </div>
  <//>`;
}

export const trustAsk = signal<ProjectInfo | null>(null);

export function TrustModal(): VNode | null {
  const p = trustAsk.value;
  const sessions = svc('sessions');
  const [busy, setBusy] = useState(false);
  if (!p) return null;
  async function answer(trusted: boolean) {
    if (!p) return;
    setBusy(true);
    const r = await call('projects.setTrust', { path: p.path, trusted });
    setBusy(false);
    trustAsk.value = null;
    if (!r.ok) toast(r.error);
    await sessions.refresh();
  }
  return html`<${Modal} cls="ask" role="alertdialog" labelledby="trust-h" sticky onClose=${() => { trustAsk.value = null; }}>
    <h3 id="trust-h"><${I} d=${IC.shield} />${L('Доверять настройкам проекта?', 'Trust the project settings?')}</h3>
    <p>${L('В папке ', 'The folder ')}<b>${p.name}</b>${L(' есть каталог ', ' has a ')}<code>.pi/</code>${L(': команды, навыки, расширения и настройки проекта. pi загрузит их, только если вы доверяете проекту. Расширения выполняют код на вашем компьютере.', ' directory: project commands, skills, extensions and settings. pi loads them only if you trust the project. Extensions run code on your computer.')}</p>
    <p class="p-note">${p.path}</p>
    <div class="row"><${Button} kind="primary" disabled=${busy} onClick=${() => void answer(true)}>${L('Да, доверять', 'Yes, trust')}<//><${Button} disabled=${busy} onClick=${() => void answer(false)}>${L('Нет', 'No')}<//></div>
  <//>`;
}

export const confirmAsk = signal<{ title: string; text: string; ok: string; run: () => Promise<unknown> } | null>(null);

export function ConfirmModal(): VNode | null {
  const c = confirmAsk.value;
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const close = () => { confirmAsk.value = null; };
  // A second question comes while the first still runs, with its buttons disabled.
  useLayoutEffect(() => { if (c && !busy) cancel.current?.focus(); }, [c, busy]);
  if (!c) return null;
  async function ok() {
    if (!c) return;
    setBusy(true);
    try {
      await c.run();
    } finally {
      setBusy(false);
      // It may have asked something else.
      if (confirmAsk.value === c) close();
    }
  }
  return html`<${Modal} cls="ask confirm" role="alertdialog" labelledby="confirm-h" describedby="confirm-t" onClose=${() => { if (!busy) close(); }}>
    <h3 id="confirm-h">${c.title}</h3>
    <p id="confirm-t">${c.text}</p>
    <div class="row"><${Button} kind="danger" disabled=${busy} onClick=${() => void ok()}>${c.ok}<//><${Button} ref=${cancel} disabled=${busy} onClick=${close}>${L('Отмена', 'Cancel')}<//></div>
  <//>`;
}

export function Toasts(): VNode | null {
  const list = toasts.value;
  if (!list.length) return null;
  return html`<div class="toasts" role="status">${list.map((t) => html`<div key=${t.id} class="toast">${typeof t.text === 'string' ? t.text : html`<b>${tx(errorText(t.text).title)}</b> <span class="muted">${t.text.message}</span>`}</div>`)}</div>`;
}
