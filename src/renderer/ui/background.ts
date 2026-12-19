/**
 * The "Background tasks" tab of the right sidebar and the line above the composer: everything the
 * session's pi started that runs apart from the chat, commands and subagents alike, as one list.
 */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useRef } from 'preact/hooks';
import { firstLine, type ProcessSnapshot } from '../../shared/processes.ts';
import type { SubagentSnapshot } from '../../shared/subagents.ts';
import { svc, viewState } from '../ctx.ts';
import { L, locale, ruCount } from '../i18n.ts';
import { fmtDuration } from '../logic/format.ts';
import { isLive, type ComposerSlotProps, type SessionView, type ViewProps } from '../types.ts';
import { Elapsed } from './activity.ts';
import { CopyButton, I, IC, IconButton } from './kit/index.ts';
import { Output, statusText, succeeded } from './processes.ts';
import { showSubagent } from './subagents.ts';

export const BACKGROUND_PANEL = 'processes';
/** Ended tasks shown at first, and added by "Show more". */
const ENDED_PAGE = 10;

/** The command whose card is open in the tab; null: none. Subagents open in a tab of their own. */
export const openProcess = viewState(() => signal<string | null>(null));
const endedFolded = viewState(() => signal(false));
const endedShown = viewState(() => signal(ENDED_PAGE));
/**
 * Tasks the user cleared, as `id@endedAt`: only the renderer forgets them, so a subagent that is
 * continued and ends again comes back.
 */
const cleared = viewState(() => signal<ReadonlySet<string>>(new Set()));

interface Task {
  id: string;
  title: string;
  tip: string;
  running: boolean;
  startedAt: number;
  endedAt: number | null;
  /** How it ended, when not plainly well; `bad` for a failure rather than a stop. */
  problem: { text: string; bad: boolean } | null;
  stop: (() => void) | null;
  process: ProcessSnapshot | null;
  subagent: SubagentSnapshot | null;
}

const clearKey = (t: Pick<Task, 'id' | 'endedAt'>) => `${t.id}@${t.endedAt}`;

function fromProcess(p: ProcessSnapshot, s: SessionView): Task {
  const running = p.status === 'running';
  return {
    id: p.id, title: firstLine(p.command), tip: p.command, running, startedAt: p.startedAt, endedAt: p.endedAt,
    problem: running || succeeded(p) ? null : { text: statusText(p), bad: p.status !== 'stopped' },
    stop: running && isLive(s) ? () => void svc('processes').stop(s, p.id) : null,
    process: p, subagent: null,
  };
}

function fromSubagent(x: SubagentSnapshot, s: SessionView): Task {
  const running = x.status === 'running';
  const problem = x.status === 'error' ? { text: L('ошибка', 'failed'), bad: true }
    : x.status === 'stopped' ? { text: L('остановлен', 'stopped'), bad: false }
      : x.partial && !running ? { text: L('лимит ходов', 'turn limit'), bad: false } : null;
  return {
    id: x.id, title: x.description, tip: [x.description, x.error].filter(Boolean).join('\n'), running, startedAt: x.startedAt, endedAt: x.endedAt, problem,
    stop: running && isLive(s) ? () => void svc('subagents').stop(s, x.id) : null,
    process: null, subagent: x,
  };
}

/** Every task of the session that the user did not clear. */
function tasksOf(s: SessionView): Task[] {
  const hidden = cleared(s).value;
  return [
    ...[...svc('processes').of(s).value.values()].map((p) => fromProcess(p, s)),
    ...[...svc('subagents').of(s).value.values()].map((x) => fromSubagent(x, s)),
  ].filter((t) => t.running || !hidden.has(clearKey(t)));
}

function Took({ t }: { t: Task }): VNode | null {
  if (t.endedAt === null) return html`<${Elapsed} key=${t.startedAt} since=${t.startedAt} />`;
  return html`<span class="elapsed">${fmtDuration(t.endedAt - t.startedAt, locale.value)}</span>`;
}

function ProcessBody({ p }: { p: ProcessSnapshot }): VNode {
  return html`<div class="proc-card-b">
    <pre class="proc-cmd">$ ${p.command}</pre>
    <div class="proc-info">
      <span class="p-note">${statusText(p)}${p.pid !== null ? ` · PID ${p.pid}` : ''}${p.subagent ? ` · ${L('субагент', 'subagent')} ${p.subagent}` : ''}</span>
      <span class="grow"></span>
      ${p.log && html`<${CopyButton} kind="quiet" text=${p.log} label=${L('Путь к логу', 'Log path')} />`}
    </div>
    <${Output} p=${p} />
  </div>`;
}

/** A command opens its card in place; a subagent opens its own tab. */
function Row({ t, s }: { t: Task; s: SessionView }): VNode {
  const opened = openProcess(s);
  const open = t.process !== null && opened.value === t.id;
  const ref = useRef<HTMLDivElement>(null);
  // Opened from the composer or a note, the card may be below the fold.
  useEffect(() => { if (open) ref.current?.scrollIntoView({ block: 'nearest' }); }, [open]);
  const sub = t.subagent;
  const go = sub ? () => showSubagent(s, { id: sub.id, file: sub.file, title: sub.description }) : () => { opened.value = open ? null : t.id; };
  return html`<div class=${'proc-card' + (open ? ' open' : '')} ref=${ref}>
    <div class="proc-card-h">
      <button class="proc-toggle" aria-expanded=${sub ? undefined : open} title=${t.tip} onClick=${go}>
        ${sub ? html`<span class="proc-title">${t.title}</span>` : html`<code class="proc-title">${t.title}</code>`}
        <${I} d=${sub ? IC.forward : open ? IC.chevDown : IC.chev} />
        <span class="grow"></span>
        <span class="proc-meta">${t.problem && html`<span class=${t.problem.bad ? 'bad' : ''}>${t.problem.text} · </span>`}<${Took} t=${t} /></span>
      </button>
      ${t.stop && html`<${IconButton} small cls="proc-stop" icon=${IC.stop} label=${`${L('Остановить', 'Stop')}: ${t.title}`} title=${L('Остановить', 'Stop')} onClick=${t.stop} />`}
    </div>
    ${open && t.process && html`<${ProcessBody} p=${t.process} />`}
  </div>`;
}

export function BackgroundPanel({ s }: ViewProps): VNode {
  const all = tasksOf(s);
  const running = all.filter((t) => t.running).sort((a, b) => b.startedAt - a.startedAt);
  const ended = all.filter((t) => !t.running).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const folded = endedFolded(s);
  const shown = endedShown(s);
  if (all.length === 0) {
    return html`<div class="p-empty">${L('Фоновых задач нет. Здесь появятся серверы, тесты, другие команды и субагенты, которых агент запустит.', 'No background tasks. Servers, tests, other commands and subagents the agent starts appear here.')}</div>`;
  }
  // An ended card opened from elsewhere is shown, however far down it is.
  const wanted = ended.findIndex((t) => t.process && t.id === openProcess(s).value);
  const limit = Math.max(shown.value, wanted + 1);
  return html`
    ${running.length > 0 && html`<section class="proc-sec">
      <h3 class="proc-sec-h">${L('Выполняется', 'Running')} ${running.length}</h3>
      ${running.map((t) => html`<${Row} key=${t.id} t=${t} s=${s} />`)}
    </section>`}
    ${ended.length > 0 && html`<section class="proc-sec">
      <h3 class="proc-sec-h"><button aria-expanded=${!folded.value} onClick=${() => { folded.value = !folded.value; }}>
        ${L('Завершено', 'Completed')} ${ended.length}<${I} d=${folded.value ? IC.chev : IC.chevDown} />
      </button></h3>
      ${!folded.value && html`
        ${ended.slice(0, limit).map((t) => html`<${Row} key=${t.id} t=${t} s=${s} />`)}
        ${ended.length > limit && html`<button class="proc-more" onClick=${() => { shown.value = limit + ENDED_PAGE; }}>${L('Показать ещё', 'Show more')}</button>`}`}
    </section>`}`;
}

/** In the panel's head: hides the ended tasks. */
export function BackgroundActions({ s }: ViewProps): VNode {
  const ended = tasksOf(s).filter((t) => !t.running);
  const label = L('Убрать завершённые', 'Clear completed');
  const clear = () => { cleared(s).value = new Set([...cleared(s).value, ...ended.map(clearKey)]); };
  return html`<${IconButton} icon=${IC.trash} label=${label} disabled=${ended.length === 0} onClick=${clear} />`;
}

/** Above the composer while tasks run; opens the tab. */
export function BackgroundChip({ s }: ComposerSlotProps): VNode | null {
  // Not a `useComputed`: the composer keeps this component when the user switches sessions.
  const running = tasksOf(s).filter((t) => t.running);
  if (running.length === 0) return null;
  const n = running.length;
  const one = n === 1 ? running[0]! : null;
  const text = locale.value === 'en' ? `${n} background task${n === 1 ? '' : 's'}` : ruCount(n, 'фоновая задача', 'фоновые задачи', 'фоновых задач');
  return html`<div class="proc-chip-row"><button class="proc-chip" title=${running.map((t) => t.title).join('\n')} onClick=${() => svc('processes').show(s, one?.process ? one.id : undefined)}>
    <span class="spin"></span>${text}${one && (one.process ? html`<code>${one.title}</code>` : html`<span class="proc-chip-t">${one.title}</span>`)}
  </button></div>`;
}
