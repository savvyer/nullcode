/**
 * The "Background tasks" tab of the right sidebar and the line above the composer: everything the
 * session's pi started that runs apart from the chat, commands and subagents alike, as one list.
 */
import { computed, signal } from '@preact/signals';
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
import { Output, statusText } from './processes.ts';
import { showSubagent, STATUS_LABEL } from './subagents.ts';

/** The id of the tab when it listed commands only: the open tab and the shown panel are stored under it. */
export const BACKGROUND_PANEL = 'processes';
/** Ended tasks shown at first, and added by "Show more". */
const ENDED_PAGE = 10;

/** Subagents open in a tab of their own, so only a command's card opens here. */
export const openProcess = viewState(() => signal<string | null>(null));
const endedFolded = viewState(() => signal(false));
const endedShown = viewState(() => signal(ENDED_PAGE));
/**
 * Tasks the user cleared, as `id@endedAt`: only the renderer forgets them, so a subagent that is
 * continued and ends again comes back.
 */
const cleared = viewState(() => signal<ReadonlySet<string>>(new Set()));

type Source = { kind: 'process'; p: ProcessSnapshot } | { kind: 'subagent'; x: SubagentSnapshot };
type Task = Source & {
  id: string;
  title: string;
  tip: string;
  running: boolean;
  startedAt: number;
  endedAt: number | null;
  /** How it ended, when not plainly well; `bad` for a failure rather than a stop. */
  problem: { text: string; bad: boolean } | null;
};

const clearKey = (t: Pick<Task, 'id' | 'endedAt'>) => `${t.id}@${t.endedAt}`;

function fromProcess(p: ProcessSnapshot): Task {
  const running = p.status === 'running';
  const ok = p.status === 'gone' || (p.status === 'exited' && p.exitCode === 0);
  return {
    kind: 'process', p, id: p.id, title: firstLine(p.command), tip: p.command, running, startedAt: p.startedAt, endedAt: p.endedAt,
    problem: running || ok ? null : { text: statusText(p), bad: p.status !== 'stopped' },
  };
}

function fromSubagent(x: SubagentSnapshot): Task {
  const running = x.status === 'running';
  const problem = x.status === 'error' || x.status === 'stopped' ? { text: STATUS_LABEL[x.status](), bad: x.status === 'error' }
    : x.partial && !running ? { text: L('лимит ходов', 'turn limit'), bad: false } : null;
  return {
    kind: 'subagent', x, id: x.id, title: x.description, tip: [x.description, x.error].filter(Boolean).join('\n'), running, startedAt: x.runStartedAt, endedAt: x.endedAt, problem,
  };
}

/** Every task of the session that the user did not clear; one list for the tab, its head and the composer. */
const tasksOf = viewState((s) => computed(() => {
  const hidden = cleared(s).value;
  // A command opened from its note in the chat shows even when it was cleared.
  const wanted = openProcess(s).value;
  return [
    ...[...svc('processes').of(s).value.values()].map(fromProcess),
    ...[...svc('subagents').of(s).value.values()].map(fromSubagent),
  ].filter((t) => t.running || t.id === wanted || !hidden.has(clearKey(t)));
}));

function stop(t: Task, s: SessionView): void {
  if (!isLive(s)) return;
  if (t.kind === 'process') void svc('processes').stop(s, t.id);
  else void svc('subagents').stop(s, t.id);
}

function Took({ t }: { t: Task }): VNode | null {
  if (t.running) return html`<${Elapsed} key=${t.startedAt} since=${t.startedAt} />`;
  // A subagent reopened from its file has no end time.
  return t.endedAt === null ? null : html`<span class="elapsed">${fmtDuration(t.endedAt - t.startedAt, locale.value)}</span>`;
}

/** A command reads as code, a subagent as its description. */
const Title = ({ t, cls }: { t: Task; cls: string }): VNode => (t.kind === 'process' ? html`<code class=${cls}>${t.title}</code>` : html`<span class=${cls}>${t.title}</span>`);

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

function Row({ t, s }: { t: Task; s: SessionView }): VNode {
  const opened = openProcess(s);
  const open = t.kind === 'process' && opened.value === t.id;
  const ref = useRef<HTMLDivElement>(null);
  // Opened from the composer or a note, the card may be below the fold.
  useEffect(() => { if (open) ref.current?.scrollIntoView({ block: 'nearest' }); }, [open]);
  const go = t.kind === 'subagent' ? () => showSubagent(s, { id: t.id, file: t.x.file, title: t.title }) : () => { opened.value = open ? null : t.id; };
  return html`<div class=${'proc-card' + (open ? ' open' : '')} ref=${ref}>
    <div class="proc-card-h">
      <button class="proc-toggle" aria-expanded=${t.kind === 'process' ? open : undefined} data-tip=${t.tip} onClick=${go}>
        <${Title} t=${t} cls="proc-title" />
        <${I} d=${t.kind === 'subagent' ? IC.forward : IC.chev} cls=${open ? 'rot' : ''} />
        <span class="grow"></span>
        <span class="proc-meta">${t.problem && html`<span class=${t.problem.bad ? 'bad' : ''}>${t.problem.text}${t.running || t.endedAt !== null ? ' · ' : ''}</span>`}<${Took} t=${t} /></span>
      </button>
      ${t.running && isLive(s) && html`<${IconButton} small icon=${IC.stop} label=${`${L('Остановить', 'Stop')}: ${t.title}`} tip=${L('Остановить', 'Stop')} onClick=${() => stop(t, s)} />`}
    </div>
    ${t.kind === 'process' && open && html`<${ProcessBody} p=${t.p} />`}
  </div>`;
}

export function BackgroundPanel({ s }: ViewProps): VNode {
  const all = tasksOf(s).value;
  const running = all.filter((t) => t.running).sort((a, b) => b.startedAt - a.startedAt);
  const ended = all.filter((t) => !t.running).sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  const folded = endedFolded(s);
  const shown = endedShown(s);
  if (all.length === 0) {
    return html`<div class="p-empty">${L('Фоновых задач нет. Здесь появятся серверы, тесты, другие команды и субагенты, которых агент запустит.', 'No background tasks. Servers, tests, other commands and subagents the agent starts appear here.')}</div>`;
  }
  // An ended card opened from elsewhere is shown, however far down it is.
  const wanted = ended.findIndex((t) => t.kind === 'process' && t.id === openProcess(s).value);
  const limit = Math.max(shown.value, wanted + 1);
  return html`
    ${running.length > 0 && html`<section class="proc-sec">
      <h3 class="proc-sec-h">${L('Выполняется', 'Running')} ${running.length}</h3>
      ${running.map((t) => html`<${Row} key=${t.id} t=${t} s=${s} />`)}
    </section>`}
    ${ended.length > 0 && html`<section class="proc-sec">
      <h3 class="proc-sec-h"><button aria-expanded=${!folded.value} onClick=${() => { folded.value = !folded.value; }}>
        ${L('Завершено', 'Completed')} ${ended.length}<${I} d=${IC.chev} cls=${folded.value ? '' : 'rot'} />
      </button></h3>
      ${!folded.value && html`
        ${ended.slice(0, limit).map((t) => html`<${Row} key=${t.id} t=${t} s=${s} />`)}
        ${ended.length > limit && html`<button class="proc-more" onClick=${() => { shown.value = limit + ENDED_PAGE; }}>${L('Показать ещё', 'Show more')}</button>`}`}
    </section>`}`;
}

/** In the panel's head: hides the ended tasks. */
export function BackgroundActions({ s }: ViewProps): VNode {
  const any = tasksOf(s).value.some((t) => !t.running);
  const label = L('Убрать завершённые', 'Clear completed');
  const clear = () => {
    const ended = tasksOf(s).value.filter((t) => !t.running);
    cleared(s).value = new Set([...cleared(s).value, ...ended.map(clearKey)]);
    // An open card is shown even when cleared.
    if (ended.some((t) => t.id === openProcess(s).value)) openProcess(s).value = null;
  };
  return html`<${IconButton} icon=${IC.trash} label=${label} disabled=${!any} onClick=${clear} />`;
}

/** Above the composer while tasks run; opens the tab. */
export function BackgroundChip({ s }: ComposerSlotProps): VNode | null {
  // Not a `useComputed`: the composer keeps this component when the user switches sessions.
  // A subagent the agent waits for is its current step, which the chat shows.
  const running = tasksOf(s).value.filter((t) => t.running && (t.kind === 'process' || t.x.background));
  if (running.length === 0) return null;
  const n = running.length;
  const one = n === 1 ? running[0]! : null;
  const text = locale.value === 'en' ? `${n} background task${n === 1 ? '' : 's'}` : ruCount(n, 'фоновая задача', 'фоновые задачи', 'фоновых задач');
  return html`<div class="proc-chip-row"><button class="proc-chip" data-tip=${running.map((t) => t.title).join('\n')} onClick=${() => svc('background').show(s, one?.kind === 'process' ? one.id : undefined)}>
    <${I} d=${IC.pulse} />${text}${one && html`<${Title} t=${one} cls="proc-chip-t" />`}
  </button></div>`;
}
