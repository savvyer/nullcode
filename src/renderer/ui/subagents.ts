import { computed, signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { SessionEntry } from '../../shared/pi-types.ts';
import type { SubagentSnapshot, SubagentStatus } from '../../shared/subagents.ts';
import { call } from '../bridge.ts';
import { svc, viewState } from '../ctx.ts';
import { L, locale } from '../i18n.ts';
import { fmtDuration, fmtK } from '../logic/format.ts';
import { fromEntries, toolItem, type CustomItem, type ToolItem } from '../logic/transcript.ts';
import { isLive, type ItemProps, type SessionView, type ViewProps } from '../types.ts';
import { Elapsed, Working } from './activity.ts';
import { I, IC, IconButton, Status } from './kit/index.ts';
import { Markdown } from './md.ts';
import { doing, str } from './items.ts';
import { ItemBody } from './shell.ts';
import { showPanel } from './panels.ts';

export const SUBAGENT_PANEL = 'subagent';

export interface OpenSubagent { id: string | null; file: string | null; title: string }
/** The subagent whose tab is open in the session. */
export const openSubagent = viewState(() => signal<OpenSubagent | null>(null));

/** Opens the subagent's tab in the right sidebar. */
export function showSubagent(s: SessionView, o: OpenSubagent): void {
  openSubagent(s).value = o;
  showPanel(s, SUBAGENT_PANEL);
}

/** What a card knows about its subagent: the live snapshot, or what the tool call recorded. */
interface CardData { id: string | null; file: string | null; title: string; status: SubagentStatus | 'pending'; snap: SubagentSnapshot | null }

export const STATUS_LABEL: Record<CardData['status'], () => string> = {
  pending: () => L('запускается', 'starting'),
  running: () => L('работает', 'working'),
  idle: () => L('готово', 'done'),
  error: () => L('ошибка', 'failed'),
  stopped: () => L('остановлен', 'stopped'),
};

/**
 * The snapshot of one subagent: the component re-renders when that snapshot changes, not on every
 * snapshot of the view. The computed is rebuilt when `key` (what `match` looks for) changes, since
 * it only re-runs when the snapshot map does.
 */
function useSnapshot(s: SessionView, key: string, match: (snaps: Map<string, SubagentSnapshot>) => SubagentSnapshot | undefined): SubagentSnapshot | undefined {
  const subs = svc('subagents');
  return useMemo(() => computed(() => match(subs.of(s).value)), [subs, s, key]).value;
}

function cardData(t: ToolItem, snap: SubagentSnapshot | undefined): CardData {
  const details = (t.details ?? {}) as { id?: unknown; file?: unknown };
  const args = t.args as { description?: unknown; prompt?: unknown };
  // Without a snapshot (pi stopped, or an older session) the tool call is all there is.
  const status: CardData['status'] = snap?.status ?? (t.status === 'error' ? 'error' : t.status === 'cancelled' ? 'stopped' : t.status === 'done' ? 'idle' : 'pending');
  return {
    id: snap?.id ?? (str(details.id) || null),
    file: snap?.file ?? (str(details.file) || null),
    title: snap?.description ?? (str(args.description) || str(args.prompt).slice(0, 80)),
    status,
    snap: snap ?? null,
  };
}

function usageText(s: SubagentSnapshot): string {
  const parts = [[s.model, s.thinking].filter(Boolean).join(':'), L(`ходов: ${s.turns}`, `${s.turns} turns`), `↑${fmtK(s.usage.input + s.usage.cacheRead)} ↓${fmtK(s.usage.output)}`];
  if (s.usage.cost > 0) parts.push(`$${s.usage.cost.toFixed(s.usage.cost < 0.1 ? 4 : 2)}`);
  if (s.endedAt !== null) parts.push(fmtDuration(s.endedAt - s.startedAt, locale.value));
  return parts.filter(Boolean).join(' · ');
}

/** The call a subagent writes or runs, until its session file has it. */
function liveCall({ activity: a }: SubagentSnapshot): ToolItem | null {
  if (a?.kind !== 'calling' && a?.kind !== 'running') return null;
  return { ...toolItem('', a.tool ?? '', a.args ?? {}), id: 'live', status: a.kind === 'calling' ? 'pending' : 'running', startedAt: a.kind === 'running' ? a.since : null };
}

function StatusIcon({ status }: { status: CardData['status'] }): VNode {
  return html`<${Status} st=${status === 'running' || status === 'pending' ? 'running' : status === 'idle' ? 'done' : status === 'error' ? 'error' : 'cancelled'} />`;
}

export function SubagentCard({ it, s }: ItemProps): VNode {
  const t = it as ToolItem;
  const subs = svc('subagents');
  const detailsId = str((t.details as { id?: unknown } | undefined)?.id);
  const snap = useSnapshot(s, `${detailsId}:${t.toolCallId}`, (m) => m.get(detailsId) ?? [...m.values()].find((x) => x.toolCallId === t.toolCallId));
  const d = cardData(t, snap);
  // The whole card opens the subagent's tab; a call with nowhere to open stays a plain card.
  const openable = !!(d.file || d.id);
  const open = () => showSubagent(s, { id: d.id, file: d.file, title: d.title });
  return html`<div class=${`tool sub ${d.status}${openable ? ' openable' : ''}`}>
    <${openable ? 'button' : 'div'} class="sub-open" onClick=${openable ? open : undefined}>
      <span class="sub-h">
        <span class="tool-st"><${StatusIcon} status=${d.status} /></span>
        <span class="tool-n">${L('Субагент', 'Subagent')}</span>
        <span class="tool-t" data-tip=${d.title}>${d.title}</span>
        <span class="tool-d">${d.status === 'running'
          ? html`${L('выполняется', 'running')}${snap && html` <${Elapsed} key=${snap.runStartedAt} since=${snap.runStartedAt} />`}`
          : STATUS_LABEL[d.status]()}</span>
      </span>
      <span class="sub-b">
        <span class="sub-meta">
          ${snap && html`<span>${usageText(snap)}</span>`}
          ${snap?.partial && html`<span class="warn-t">${L('остановлен по лимиту ходов', 'stopped at the turn limit')}</span>`}
          ${snap?.error && html`<span class="warn-t">${snap.error}</span>`}
          ${!snap && t.status !== 'pending' && html`<span>${(t.args as { background?: unknown }).background === false ? L('ждал ответа', 'waited for the reply') : L('в фоне', 'in the background')}</span>`}
        </span>
      </span>
    <//>
    ${d.status === 'running' && d.id && isLive(s) && html`<${IconButton} small icon=${IC.stop} label=${`${L('Остановить', 'Stop')}: ${d.title}`} tip=${L('Остановить', 'Stop')} onClick=${() => void subs.stop(s, d.id!)} />`}
  </div>`;
}

/** The final reply inside `<subagent_result ...>`, without the wrapper the model reads. */
function resultBody(text: string): string {
  return text.replace(/^<subagent_result[^>]*>\n?/, '').replace(/\n?<\/subagent_result>\s*$/, '');
}

export function SubagentResultView({ it, s }: ItemProps): VNode {
  const c = it as CustomItem;
  const [expanded, setExpanded] = useState(false);
  const details = (c.details ?? {}) as { id?: unknown; status?: unknown };
  const id = str(details.id);
  const snap = useSnapshot(s, id, (m) => m.get(id));
  const status = str(details.status);
  const label = status === 'stopped' ? L('Субагент остановлен', 'Subagent stopped') : status === 'error' ? L('Субагент завершился с ошибкой', 'Subagent failed') : L('Ответ субагента', 'Subagent reply');
  return html`<div class="sub-res">
    <button class="sub-res-h" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>
      <${I} d=${IC.chev} cls=${expanded ? 'rot' : ''} />${label}${snap ? `: ${snap.description}` : ''}
    </button>
    ${expanded && html`<div class="sub-res-b"><${Markdown} text=${resultBody(c.text)} /></div>`}
  </div>`;
}

/** Entries of the open subagent's file read so far, and where to continue. */
interface Loaded { file: string; entries: SessionEntry[]; next: number }

export function SubagentPanel({ s }: ViewProps): VNode | null {
  const subs = svc('subagents');
  const o = openSubagent(s).value;
  const openId = o?.id ?? '';
  const snap = useSnapshot(s, openId, (m) => (openId ? m.get(openId) : undefined));
  const file = snap?.file ?? o?.file ?? null;
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [text, setText] = useState('');
  // Reads on from the last offset when the subagent went on to something else (its file then has what it finished); at most every 300 ms.
  const now = snap?.activity;
  const progress = snap ? `${snap.status}:${snap.turns}:${now?.kind}:${now?.tool}:${now?.count}:${now?.since}` : '';
  const current = loaded?.file === file ? loaded : null;
  const latest = useRef(current);
  latest.current = current;
  useEffect(() => {
    if (!file) return;
    const timer = setTimeout(async () => {
      // Not when the timer is set: a read still under way then may move on before this one starts.
      const from = latest.current?.next ?? 0;
      const r = await call('subagents.entries', { file, from });
      if (!r.ok) return setError(r.error.message);
      setError(null);
      // A read that started from an offset another read already moved past is dropped.
      setLoaded((prev) => {
        const known = prev?.file === file ? prev : null;
        if ((known?.next ?? 0) !== from) return prev;
        if (known && r.value.next === from) return prev;
        return { file, entries: known ? [...known.entries, ...r.value.entries] : r.value.entries, next: r.value.next };
      });
    }, current ? 300 : 0);
    return () => clearTimeout(timer);
  }, [file, progress]);
  const running = snap?.status === 'running';
  const items = useMemo(() => (current ? fromEntries(current.entries, current.entries.at(-1)?.id ?? null, undefined, running).items : []), [current?.entries, running]);
  // The same rows while only the snapshot changes, which is several times a second.
  const rows = useMemo(() => items.map((it) => html`<${ItemBody} key=${it.id} it=${it} s=${s} />`), [items, s]);
  const ta = useRef<HTMLTextAreaElement>(null);
  // The field grows with its text like the main composer's, so the empty box stays one line.
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);
  if (!o) return null;
  const live = running ? liveCall(snap) : null;
  const showLive = live && (live.status === 'pending' || !items.some((i) => i.kind === 'tool' && i.status === 'running'));
  // A subagent can always be continued: its pi session is opened again from its file.
  const canWrite = !!o.id && isLive(s);
  const send = async () => {
    const message = text.trim();
    if (!message || !o.id || !isLive(s)) return;
    if (await subs.send(s, o.id, message)) setText('');
  };
  return html`<div class="sub-panel">
    <div class="sub-p-h">
      <b>${snap?.description ?? o.title}</b>
      ${snap && html`<span class="p-note">${STATUS_LABEL[snap.status]()} · ${usageText(snap)}</span>`}
      ${running && o.id && isLive(s) && html`<${IconButton} small icon=${IC.stop} label=${`${L('Остановить', 'Stop')}: ${snap?.description ?? o.title}`} tip=${L('Остановить', 'Stop')} onClick=${() => void subs.stop(s, o.id!)} />`}
    </div>
    ${error && html`<div class="p-note warn">${error}</div>`}
    ${!file && html`<div class="p-note">${L('Переписка появится после первого ответа модели.', 'The transcript appears after the first model reply.')}</div>`}
    <div class="sub-p-items">${rows}${showLive && html`<${ItemBody} key="live" it=${live} s=${s} />`}
      ${running && html`<${Working} text=${doing(snap.activity)} since=${snap.activity?.since} />`}</div>
    ${canWrite && html`<div class="sub-p-in"><div class="composer">
      <div class="c-line">
        <textarea rows="1" ref=${ta} aria-label=${L('Сообщение субагенту', 'Message to the subagent')} value=${text} placeholder=${running ? L('Сообщение субагенту: он прочитает его после текущего шага', 'A message to the subagent: it reads it after its current step') : L('Продолжить работу субагента: он помнит всю свою переписку', 'Continue the subagent\'s work: it remembers its whole transcript')}
          onInput=${(e: Event) => setText((e.target as HTMLTextAreaElement).value)}
          onKeyDown=${(e: KeyboardEvent) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); void send(); } }}></textarea>
        <button class="send" disabled=${!text.trim()} onClick=${() => void send()} aria-label=${L('Отправить', 'Send')} data-tip=${L('Отправить (Enter)', 'Send (Enter)')}><${I} d=${IC.up} /></button>
      </div>
    </div></div>`}
  </div>`;
}
