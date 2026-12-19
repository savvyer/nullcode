/** The "Background tasks" tab of the right sidebar, the line above the composer while some run, and the note of one that ended. */
import { signal } from '@preact/signals';
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { firstLine, MAX_OUTPUT_READ, type ProcessSnapshot } from '../../shared/processes.ts';
import { terminalText } from '../../shared/terminal.ts';
import { call } from '../bridge.ts';
import { svc, viewState } from '../ctx.ts';
import { L, locale, ruCount } from '../i18n.ts';
import { fmtDuration } from '../logic/format.ts';
import type { CustomItem } from '../logic/transcript.ts';
import { isLive, type ComposerSlotProps, type ItemProps, type ViewProps } from '../types.ts';
import { Elapsed } from './activity.ts';
import { Button, CopyButton, I, IC, useStickToBottom } from './kit/index.ts';

export const PROCESSES_PANEL = 'processes';
/** The process whose output the tab shows; null: the newest. */
export const selectedProcess = viewState(() => signal<string | null>(null));

/** How often the output of a running process is read again. */
const POLL_MS = 700;

/** Running first, newest first. */
function ordered(map: Map<string, ProcessSnapshot>): ProcessSnapshot[] {
  return [...map.values()].sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running') || b.startedAt - a.startedAt);
}

function statusText(p: Pick<ProcessSnapshot, 'status' | 'exitCode' | 'stoppedBy'>): string {
  switch (p.status) {
    case 'running':
      return L('работает', 'running');
    case 'exited':
      return p.exitCode === 0 ? L('готово', 'done') : p.exitCode === null ? L('не запустилась', 'failed to start') : L(`код ${p.exitCode}`, `exit ${p.exitCode}`);
    case 'gone':
      return L('завершилась', 'ended');
    case 'stopped':
      return p.stoppedBy === 'user' ? L('остановлена вами', 'stopped by you')
        : p.stoppedBy === 'agent' ? L('остановлена агентом', 'stopped by the agent')
          : p.stoppedBy === 'timeout' ? L('остановлена по тайм-ауту', 'stopped at its timeout')
            : p.stoppedBy === 'limit' ? L('остановлена: вывод больше 1 ГБ', 'stopped: output over 1 GB')
              : L('остановлена с агентом', 'stopped with the agent');
  }
}

function StatusMark({ p }: { p: ProcessSnapshot }): VNode {
  if (p.status === 'running') return html`<span class="spin"></span>`;
  const ok = p.status === 'gone' || (p.status === 'exited' && p.exitCode === 0);
  return html`<span class=${'proc-st ' + (ok ? 'ok' : p.status === 'stopped' ? 'off' : 'bad')}><${I} d=${ok ? IC.check : p.status === 'stopped' ? IC.stop : IC.x} /></span>`;
}

function Took({ p }: { p: ProcessSnapshot }): VNode | null {
  if (p.endedAt === null) return html`<${Elapsed} key=${p.startedAt} since=${p.startedAt} />`;
  return html`<span class="elapsed">${fmtDuration(p.endedAt - p.startedAt, locale.value)}</span>`;
}

/** The log read so far, read on while the process runs. */
function useOutput(p: ProcessSnapshot): { text: string; error: string | null } {
  const [state, setState] = useState<{ log: string; text: string; next: number; error: string | null } | null>(null);
  const latest = useRef(state);
  latest.current = state;
  const { log, status } = p;
  useEffect(() => {
    if (!log) return;
    let stopped = false;
    const read = async () => {
      const known = latest.current?.log === log ? latest.current : null;
      const r = await call('processes.output', { file: log, from: known?.next ?? 0 });
      if (stopped) return;
      if (!r.ok) return setState({ log, text: known?.text ?? '', next: known?.next ?? 0, error: r.error.message });
      const { text, from, next } = r.value;
      if (known && !known.error && !text && next === known.next) return;
      // Only the end of a long log came: what was read before is no longer next to it.
      const joined = known && from === known.next ? known.text + text : text;
      setState({ log, text: joined.length > MAX_OUTPUT_READ ? joined.slice(-MAX_OUTPUT_READ) : joined, next, error: null });
    };
    void read();
    if (status !== 'running') return () => { stopped = true; };
    const timer = setInterval(() => void read(), POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [log, status]);
  const current = state?.log === log ? state : null;
  const text = useMemo(() => (current ? terminalText(current.text) : ''), [current?.text]);
  return { text, error: current?.error ?? null };
}

function Output({ p }: { p: ProcessSnapshot }): VNode {
  const { text, error } = useOutput(p);
  const stick = useStickToBottom(p.status === 'running', p.id);
  if (!p.log) {
    return html`<div class="p-note">${L('Команда оставила этот процесс работать сама (например, с &). Его вывод идёт туда, куда она его направила, и приложению не виден.', 'The command left this process running itself (with & for example). Its output goes where the command sent it, which the app does not see.')}</div>`;
  }
  return html`
    ${error && html`<div class="p-note warn">${error}</div>`}
    <pre class="tool-b term proc-out" ref=${stick}>${text || (p.status === 'running' ? L('Вывода пока нет.', 'No output yet.') : L('Вывода не было.', 'It printed nothing.'))}</pre>`;
}

export function ProcessesPanel({ s }: ViewProps): VNode {
  const list = ordered(svc('processes').of(s).value);
  const chosen = selectedProcess(s);
  const cur = list.find((p) => p.id === chosen.value) ?? list[0];
  if (!cur) {
    return html`<div class="p-empty">${L('Фоновых задач нет. Здесь появятся серверы, тесты и другие команды, которые агент запустит в фоне.', 'No background tasks. Servers, tests and other commands the agent starts in the background appear here.')}</div>`;
  }
  const stop = () => { if (isLive(s)) void svc('processes').stop(s, cur.id); };
  return html`
    ${list.length > 1 && html`<div class="chg-list">${list.map((p) => html`<button key=${p.id} class=${'chg proc' + (p === cur ? ' on' : '')} title=${p.command} onClick=${() => { chosen.value = p.id; }}>
      <${StatusMark} p=${p} /><code>${firstLine(p.command)}</code><span class="proc-meta">${p.status === 'running' ? html`<${Took} p=${p} />` : statusText(p)}</span>
    </button>`)}</div>`}
    <div class="proc-h">
      <${StatusMark} p=${cur} />
      <code class="proc-cmd" title=${cur.command}>${cur.command}</code>
    </div>
    <div class="row proc-row">
      <span class="p-note">${statusText(cur)} · <${Took} p=${cur} />${cur.pid !== null ? ` · PID ${cur.pid}` : ''}${cur.subagent ? ` · ${L('субагент', 'subagent')} ${cur.subagent}` : ''}</span>
      <span class="grow"></span>
      ${cur.log && html`<${CopyButton} small text=${cur.log} label=${L('Путь к логу', 'Log path')} />`}
      ${cur.status === 'running' && isLive(s) && html`<${Button} small icon=${IC.stop} onClick=${stop}>${L('Остановить', 'Stop')}<//>`}
    </div>
    <${Output} key=${cur.id} p=${cur} />`;
}

/** Above the composer while processes run; opens the tab. */
export function ProcessesChip({ s }: ComposerSlotProps): VNode | null {
  // Not a `useComputed`: the composer keeps this component when the user switches sessions.
  const running = [...svc('processes').of(s).value.values()].filter((p) => p.status === 'running');
  if (running.length === 0) return null;
  const n = running.length;
  const text = locale.value === 'en' ? `${n} background task${n === 1 ? '' : 's'}` : ruCount(n, 'фоновая задача', 'фоновые задачи', 'фоновых задач');
  return html`<div class="proc-chip-row"><button class="proc-chip" title=${running.map((p) => firstLine(p.command)).join('\n')} onClick=${() => svc('processes').show(s, n === 1 ? running[0]!.id : undefined)}>
    <span class="spin"></span>${text}${n === 1 && html`<code>${firstLine(running[0]!.command)}</code>`}
  </button></div>`;
}

/** The note the agent got when a process ended. */
export function ProcessResultView({ it, s }: ItemProps): VNode {
  const c = it as CustomItem;
  const [expanded, setExpanded] = useState(false);
  const d = (c.details ?? {}) as Partial<ProcessSnapshot>;
  const id = typeof d.id === 'string' ? d.id : '';
  // Written for the model: what happened, its last output, and where the full one is.
  const body = c.text.replace(/^<background_result[^>]*>\n/, '').replace(/\n?<\/background_result>\s*$/, '');
  const how = d.status ? statusText({ status: d.status, exitCode: d.exitCode ?? null, stoppedBy: d.stoppedBy ?? null }) : '';
  return html`<div class="sub-res">
    <span class="proc-res-h">
      <button class="sub-res-h" aria-expanded=${expanded} onClick=${() => setExpanded(!expanded)}>
        <${I} d=${IC.chev} cls=${expanded ? 'rot' : ''} />${L('Фоновая команда', 'Background command')}${d.command ? html` <code>${d.command}</code>` : ''}${how && ` · ${how}`}
      </button>
      ${id && html`<${Button} kind="quiet" onClick=${() => svc('processes').show(s, id)}>${L('Открыть', 'Open')}<//>`}
    </span>
    ${expanded && html`<pre class="tool-b term proc-res-b">${body}</pre>`}
  </div>`;
}
