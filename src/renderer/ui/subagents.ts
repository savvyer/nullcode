/**
 * Subagent UI: the card of a `subagent` tool call, the line of a background subagent's result
 * message, and the right panel with a subagent's transcript, where the user can write to it or
 * stop it. State comes from the `subagents` service (snapshots the extension reports, per view).
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SessionEntry } from '../../shared/pi-types.ts';
import type { SubagentSnapshot, SubagentStatus } from '../../shared/subagents.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L, locale } from '../i18n.ts';
import { fmtDuration, fmtK } from '../logic/format.ts';
import { fromEntries, type CustomItem, type ToolItem } from '../logic/transcript.ts';
import { isLive, type ItemProps, type SessionView, type ViewProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { Markdown } from './md.ts';
import { itemView } from './shell.ts';
import { openPanel } from './state.ts';
import { Status } from './widgets.ts';

/** Panel id of the subagent transcript. */
export const SUBAGENT_PANEL = 'subagent';

/** The subagent the panel shows. */
export interface OpenSubagent { view: SessionView; id: string | null; file: string | null; title: string }
export const openSubagent = signal<OpenSubagent | null>(null);

/** What a card knows about its subagent: the live snapshot, or what the tool call recorded. */
interface CardData { id: string | null; file: string | null; title: string; status: SubagentStatus | 'pending'; snap: SubagentSnapshot | null }

const STATUS_LABEL: Record<CardData['status'], () => string> = {
  pending: () => L('запускается', 'starting'),
  running: () => L('работает', 'working'),
  idle: () => L('готово', 'done'),
  error: () => L('ошибка', 'failed'),
  stopped: () => L('остановлен', 'stopped'),
};

function cardData(t: ToolItem, snaps: Map<string, SubagentSnapshot>): CardData {
  const details = (t.details ?? {}) as { id?: unknown; file?: unknown };
  const id = typeof details.id === 'string' ? details.id : null;
  const snap = (id ? snaps.get(id) : undefined) ?? [...snaps.values()].find((s) => s.toolCallId === t.toolCallId) ?? null;
  const args = t.args as { description?: unknown; prompt?: unknown };
  const title = snap?.description ?? (typeof args.description === 'string' ? args.description : typeof args.prompt === 'string' ? args.prompt.slice(0, 80) : '');
  // Without a snapshot (pi stopped, or an older session) the tool call is all there is.
  const status: CardData['status'] = snap?.status ?? (t.status === 'error' ? 'error' : t.status === 'cancelled' ? 'stopped' : t.status === 'done' ? 'idle' : 'pending');
  return { id: snap?.id ?? id, file: snap?.file ?? (typeof details.file === 'string' ? details.file : null), title, status, snap };
}

/** Usage line: turns, tokens, cost, time. */
function usageText(s: SubagentSnapshot): string {
  const parts = [L(`ходов: ${s.turns}`, `${s.turns} turns`), `↑${fmtK(s.usage.input + s.usage.cacheRead)} ↓${fmtK(s.usage.output)}`];
  if (s.usage.cost > 0) parts.push(`$${s.usage.cost.toFixed(s.usage.cost < 0.1 ? 4 : 2)}`);
  if (s.endedAt !== null) parts.push(fmtDuration(s.endedAt - s.startedAt, locale.value));
  return parts.join(' · ');
}

function StatusIcon({ status }: { status: CardData['status'] }): VNode {
  return html`<${Status} st=${status === 'running' || status === 'pending' ? 'running' : status === 'idle' ? 'done' : status === 'error' ? 'error' : 'cancelled'} />`;
}

/** Card of a `subagent` tool call (`ui.items` `tool:subagent`). */
export function SubagentCard({ it, s }: ItemProps): VNode {
  const t = it as ToolItem;
  const subs = svc('subagents');
  const d = cardData(t, subs?.of(s).value ?? new Map());
  const open = () => {
    openSubagent.value = { view: s, id: d.id, file: d.file, title: d.title };
    openPanel(SUBAGENT_PANEL);
  };
  const snap = d.snap;
  return html`<div class=${'tool sub ' + d.status}>
    <div class="sub-h">
      <span class="tool-st"><${StatusIcon} status=${d.status} /></span>
      <span class="tool-n">${L('Субагент', 'Subagent')}</span>
      <span class="tool-t" title=${d.title}>${d.title}</span>
      <span class="tool-d">${STATUS_LABEL[d.status]()}</span>
    </div>
    <div class="sub-b">
      <span class="sub-meta">
        ${snap?.status === 'running' && snap.activity && html`<span class="sub-act">${snap.activity}…</span>`}
        ${snap && html`<span>${snap.model ?? ''}</span><span>${usageText(snap)}</span>`}
        ${snap?.partial && html`<span class="warn-t">${L('остановлен по лимиту ходов', 'stopped at the turn limit')}</span>`}
        ${snap?.error && html`<span class="warn-t">${snap.error}</span>`}
        ${!snap && t.status !== 'pending' && html`<span>${(t.args as { background?: unknown }).background === false ? L('ждал ответа', 'waited for the reply') : L('в фоне', 'in the background')}</span>`}
      </span>
      <span class="grow"></span>
      ${d.status === 'running' && d.id && isLive(s) && html`<button class="btn sm" onClick=${() => void subs?.stop(s, d.id!)}>${L('Остановить', 'Stop')}</button>`}
      ${(d.file || d.id) && html`<button class="btn sm" onClick=${open}>${L('Открыть', 'Open')}<${I} d=${IC.chev} /></button>`}
    </div>
  </div>`;
}

/** The final reply inside `<subagent_result ...>`, without the wrapper the model reads. */
function resultBody(text: string): string {
  return text.replace(/^<subagent_result[^>]*>\n?/, '').replace(/\n?<\/subagent_result>\s*$/, '');
}

/** A background subagent's result message (`ui.items` `custom:nc-subagent-result`). */
export function SubagentResultView({ it, s }: ItemProps): VNode {
  const c = it as CustomItem;
  const [expanded, setExpanded] = useState(false);
  const details = (c.details ?? {}) as { id?: unknown; status?: unknown };
  const id = typeof details.id === 'string' ? details.id : null;
  const snap = id ? svc('subagents')?.of(s).value.get(id) : undefined;
  const status = typeof details.status === 'string' ? details.status : '';
  const label = status === 'stopped' ? L('Субагент остановлен', 'Subagent stopped') : status === 'error' ? L('Субагент завершился с ошибкой', 'Subagent failed') : L('Ответ субагента', 'Subagent reply');
  return html`<div class="sub-res">
    <button class="sub-res-h" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>
      <${I} d=${IC.chev} cls=${expanded ? 'rot' : ''} />${label}${snap ? `: ${snap.description}` : ''}
    </button>
    ${expanded && html`<div class="sub-res-b"><${Markdown} text=${resultBody(c.text)} /></div>`}
  </div>`;
}

/** Right panel: the open subagent's transcript, its state, and a field to write to it. */
export function SubagentPanel({ s }: ViewProps): VNode {
  const subs = svc('subagents');
  const o = openSubagent.value;
  const snaps = subs?.of(s).value ?? new Map<string, SubagentSnapshot>();
  const snap = o?.id ? snaps.get(o.id) : undefined;
  const file = snap?.file ?? o?.file ?? null;
  const [entries, setEntries] = useState<SessionEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Re-read the file when the subagent made progress (its snapshot changed); at most every 300 ms.
  const progress = snap ? `${snap.status}:${snap.turns}:${snap.activity}` : '';
  useEffect(() => {
    if (!file) return;
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      const r = await call('subagents.entries', { file });
      if (r.ok) {
        setEntries(r.value);
        setError(null);
      } else setError(r.error.message);
    }, entries === null ? 0 : 300);
    return () => { if (timer.current) clearTimeout(timer.current); };
  }, [file, progress]);
  if (!o || o.view !== s) return html`<div class="p-empty">${L('Откройте субагента из его карточки в чате.', 'Open a subagent from its card in the chat.')}</div>`;
  const items = entries ? fromEntries(entries, entries.at(-1)?.id ?? null).items : [];
  const running = snap?.status === 'running';
  const canWrite = !!o.id && isLive(s) && snap !== undefined && snap.status !== 'stopped';
  const send = async () => {
    const message = text.trim();
    if (!message || !o.id || !isLive(s) || !subs) return;
    if (await subs.send(s, o.id, message)) setText('');
  };
  return html`<div class="sub-panel">
    <div class="sub-p-h">
      <b>${snap?.description ?? o.title}</b>
      <span class="p-note">${snap ? `${STATUS_LABEL[snap.status]()} · ${snap.model ?? ''} · ${usageText(snap)}` : L('субагент не запущен', 'not running')}</span>
      ${running && o.id && isLive(s) && html`<button class="btn sm" onClick=${() => void subs?.stop(s, o.id!)}>${L('Остановить', 'Stop')}</button>`}
    </div>
    ${error && html`<div class="p-note warn">${error}</div>`}
    ${!file && html`<div class="p-note">${L('Переписка появится после первого ответа модели.', 'The transcript appears after the first model reply.')}</div>`}
    <div class="sub-p-items">
      ${items.map((it) => {
        const C = itemView(it);
        return C ? html`<${C} key=${it.id} it=${it} s=${s} />` : null;
      })}
    </div>
    ${canWrite && html`<div class="sub-p-in">
      <textarea class="txt" rows="3" value=${text} placeholder=${running ? L('Сообщение субагенту: он прочитает его после текущего шага', 'A message to the subagent: it reads it after its current step') : L('Продолжить работу субагента', 'Continue the subagent\'s work')}
        onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
        onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(); } }}></textarea>
      <button class="btn" disabled=${!text.trim()} onClick=${() => void send()}>${L('Отправить', 'Send')}</button>
    </div>`}
  </div>`;
}
