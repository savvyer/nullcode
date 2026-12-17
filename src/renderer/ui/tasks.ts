import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { addTasks, allDone, doneCount, EMPTY_LIST, isTask, TASK_CREATE_TOOL, TASK_UPDATE_TOOL, type Task } from '../../shared/tasks.ts';
import { L } from '../i18n.ts';
import type { ToolItem } from '../logic/transcript.ts';
import { svc } from '../ctx.ts';
import type { ComposerSlotProps, ItemProps } from '../types.ts';
import { I, IC, Status } from './kit/index.ts';

const STATUS = {
  pending: () => L('ждёт', 'pending'),
  in_progress: () => L('в работе', 'in progress'),
  completed: () => L('готово', 'done'),
  deleted: () => L('удалена', 'deleted'),
};

function TaskRows({ tasks }: { tasks: Task[] }): VNode {
  return html`<ol class="tasks-l">${tasks.map((t) => html`<li key=${t.id} class=${'task ' + t.status}>
    <span class="task-st">${t.status === 'completed' ? html`<${I} d=${IC.check} />` : t.status === 'in_progress' ? html`<span class="spin"></span>` : html`<span class="task-o"></span>`}</span>
    <span class="task-s">${t.subject}</span>
    ${t.owner && html`<span class="task-w">${t.owner}</span>`}
  </li>`)}</ol>`;
}

export function TaskListSlot({ s }: ComposerSlotProps): VNode | null {
  const tasks = svc('tasks').of(s).value;
  // Keyed by session: the composer keeps this component when the user switches sessions.
  return allDone(tasks) ? null : html`<${TaskList} key=${s.id} tasks=${tasks} />`;
}

function TaskList({ tasks }: { tasks: Task[] }): VNode {
  const [open, setOpen] = useState(true);
  return html`<div class="tasks">
    <button class="tasks-h" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${I} d=${IC.chev} cls=${open ? 'rot' : ''} />${L('Задачи', 'Tasks')} · ${doneCount(tasks)}/${tasks.length}
    </button>
    ${open && html`<${TaskRows} tasks=${tasks} />`}
  </div>`;
}

/** What a create call adds, also while it is still written; a failed or interrupted call added nothing. */
function createdTasks(t: ToolItem): Task[] {
  const { tasks } = (t.args ?? {}) as { tasks?: unknown };
  if (t.name !== TASK_CREATE_TOOL || t.status === 'error' || t.status === 'cancelled' || !Array.isArray(tasks)) return [];
  const r = addTasks(EMPTY_LIST, tasks.filter((s) => typeof s === 'string'));
  return r.ok ? r.created : [];
}

/** One card for a task tool call (`ui.items` `tool:task_*`): the live list itself is above the composer. */
export function TaskCallView({ it }: ItemProps): VNode {
  const t = it as ToolItem;
  const args = (t.args ?? {}) as { id?: unknown; status?: unknown };
  const created = createdTasks(t);
  const listed = ((t.details ?? {}) as { tasks?: unknown }).tasks;
  const tasks = Array.isArray(listed) && listed.every(isTask) ? listed : created.length ? created : null;
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? (t.status === 'error' || tasks !== null);
  let what: string;
  if (t.name === TASK_CREATE_TOOL) what = L(`добавлено: ${created.length}`, `added ${created.length}`);
  else if (t.name === TASK_UPDATE_TOOL) what = typeof args.id === 'number' ? `#${args.id}${typeof args.status === 'string' && Object.hasOwn(STATUS, args.status) ? ` → ${STATUS[args.status as keyof typeof STATUS]()}` : ''}` : '';
  else what = L('список', 'list');
  return html`<div class=${'tool ' + t.status}>
    <button class="tool-h" aria-expanded=${open} onClick=${() => setToggled(!open)}>
      <span class="tool-st"><${Status} st=${t.status} /></span>
      <span class="tool-n">${L('Задачи', 'Tasks')}</span>
      <code class="tool-t" title=${what}>${what}</code>
      ${tasks && html`<span class="tool-d">${doneCount(tasks)}/${tasks.length}</span>`}
      <${I} d=${IC.chev} cls=${open ? 'rot' : ''} />
    </button>
    ${open && (tasks?.length
      ? html`<div class="tool-b"><${TaskRows} tasks=${tasks} /></div>`
      : t.output && html`<pre class="tool-b">${t.output}</pre>`)}
  </div>`;
}
