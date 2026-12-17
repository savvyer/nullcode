import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { allDone, doneCount, TASK_CREATE_TOOL, TASK_UPDATE_TOOL, type Task } from '../../shared/tasks.ts';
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

function TaskRow({ t }: { t: Task }): VNode {
  return html`<li class=${'task ' + t.status}>
    <span class="task-st">${t.status === 'completed' ? html`<${I} d=${IC.check} />` : t.status === 'in_progress' ? html`<span class="spin"></span>` : html`<span class="task-o"></span>`}</span>
    <span class="task-s">${t.subject}</span>
    ${t.owner && html`<span class="task-w">${t.owner}</span>`}
  </li>`;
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
    ${open && html`<ol class="tasks-l">${tasks.map((t) => html`<${TaskRow} key=${t.id} t=${t} />`)}</ol>`}
  </div>`;
}

/** The list at the call (its result details), else the subjects a create call is still writing. */
function callList(t: ToolItem): Task[] | null {
  const listed = ((t.details ?? {}) as { tasks?: unknown }).tasks;
  if (Array.isArray(listed)) return listed as Task[];
  const args = (t.args ?? {}) as { tasks?: unknown };
  if (t.name === TASK_CREATE_TOOL && Array.isArray(args.tasks)) {
    return (args.tasks as unknown[])
      .filter((s): s is string => typeof s === 'string')
      // Ids do not show and only key the rows; the real ones come with the result.
      .map((subject, i): Task => ({ id: i + 1, subject, status: 'pending' }));
  }
  return null;
}

/** One card for a task tool call (`ui.items` `tool:task_*`): the live list itself is above the composer. */
export function TaskCallView({ it }: ItemProps): VNode {
  const t = it as ToolItem;
  const args = (t.args ?? {}) as { tasks?: unknown; id?: unknown; status?: unknown };
  const tasks = callList(t);
  const [toggled, setToggled] = useState<boolean | null>(null);
  const open = toggled ?? (t.status === 'error' || tasks !== null);
  let what: string;
  if (t.name === TASK_CREATE_TOOL) what = L(`добавлено: ${Array.isArray(args.tasks) ? args.tasks.length : 0}`, `added ${Array.isArray(args.tasks) ? args.tasks.length : 0}`);
  else if (t.name === TASK_UPDATE_TOOL) what = typeof args.id === 'number' ? `#${args.id}${typeof args.status === 'string' && Object.hasOwn(STATUS, args.status) ? ` → ${STATUS[args.status as keyof typeof STATUS]()}` : ''}` : '';
  else what = L('список', 'list');
  return html`<div class=${'tool task-call ' + t.status}>
    <button class="tool-h" aria-expanded=${open} onClick=${() => setToggled(!open)}>
      <span class="tool-st"><${Status} st=${t.status} /></span>
      <span class="tool-n">${L('Задачи', 'Tasks')}</span>
      <code class="tool-t" title=${what}>${what}</code>
      ${tasks && html`<span class="tool-d">${doneCount(tasks)}/${tasks.length}</span>`}
      <${I} d=${IC.chev} cls=${open ? 'rot' : ''} />
    </button>
    ${open && (tasks
      ? html`<div class="tool-b"><ol class="tasks-l">${tasks.map((task) => html`<${TaskRow} key=${task.id} t=${task} />`)}</ol></div>`
      : t.output && html`<pre class="tool-b">${t.output}</pre>`)}
  </div>`;
}
