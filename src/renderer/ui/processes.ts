/** Background commands: their card's output in the Background tasks tab, and the note of one that ended. */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { MAX_OUTPUT_READ, type ProcessSnapshot } from '../../shared/processes.ts';
import { terminalText } from '../../shared/terminal.ts';
import { call } from '../bridge.ts';
import { svc } from '../ctx.ts';
import { L } from '../i18n.ts';
import type { CustomItem } from '../logic/transcript.ts';
import type { ItemProps } from '../types.ts';
import { Button, I, IC, useStickToBottom } from './kit/index.ts';

/** How often the output of a running process is read again. */
const POLL_MS = 700;

export function statusText(p: Pick<ProcessSnapshot, 'status' | 'exitCode' | 'stoppedBy'>): string {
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

export const succeeded = (p: ProcessSnapshot) => p.status === 'gone' || (p.status === 'exited' && p.exitCode === 0);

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

/** What the process printed, for its card in the tab. */
export function Output({ p }: { p: ProcessSnapshot }): VNode {
  const { text, error } = useOutput(p);
  const stick = useStickToBottom(p.status === 'running', p.id);
  if (!p.log) {
    return html`<div class="p-note">${L('Команда оставила этот процесс работать сама (например, с &). Его вывод идёт туда, куда она его направила, и приложению не виден.', 'The command left this process running itself (with & for example). Its output goes where the command sent it, which the app does not see.')}</div>`;
  }
  return html`
    ${error && html`<div class="p-note warn">${error}</div>`}
    ${text ? html`<pre class="tool-b term proc-out" ref=${stick}>${text}</pre>`
      : html`<div class="p-note">${p.status === 'running' ? L('Вывода пока нет', 'No output yet') : L('Вывода не было', 'It printed nothing')}</div>`}`;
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
