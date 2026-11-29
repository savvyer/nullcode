/**
 * Task list UI (feature `tasks`): the list above the composer and one line per task tool call in
 * the chat. The list of a view comes from the `tasks` service.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { allDone, doneCount, TASK_CREATE_TOOL, TASK_UPDATE_TOOL, type Task } from '../../shared/tasks.ts';
import { L } from '../i18n.ts';
import type { ToolItem } from '../logic/transcript.ts';
import { svc } from '../ctx.ts';
import type { ComposerSlotProps, ItemProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { Status } from './widgets.ts';

/** Status names as the chat line shows them. */
const STATUS = {
  pending: () => L('ждёт', 'pending'),
  in_progress: () => L('в работе', 'in progress'),
  completed: () => L('готово', 'done'),
  deleted: () => L('удалена', 'deleted'),
};

/** Above the composer while the session has unfinished tasks (`ui.composer`, place `above`). */
export function TaskListSlot({ s }: ComposerSlotProps): VNode | null {
  const tasks = svc('tasks')?.of(s).value ?? [];
  // Keyed by session: the composer keeps this component when the user switches sessions.
  return allDone(tasks) ? null : html`<${TaskList} key=${s.id} tasks=${tasks} />`;
}

function TaskList({ tasks }: { tasks: Task[] }): VNode {
  const [open, setOpen] = useState(true);
  return html`<div class="tasks">
    <button class="tasks-h" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${I} d=${IC.chev} cls=${open ? 'rot' : ''} />${L('Задачи', 'Tasks')} · ${doneCount(tasks)}/${tasks.length}
    </button>
    ${open && html`<ol class="tasks-l">${tasks.map((t) => html`<li key=${t.id} class=${'task ' + t.status}>
      <span class="task-st">${t.status === 'completed' ? html`<${I} d=${IC.check} />` : t.status === 'in_progress' ? html`<span class="spin"></span>` : html`<span class="task-o"></span>`}</span>
      <span class="task-s">${t.subject}</span>
      ${t.owner && html`<span class="task-w">${t.owner}</span>`}
    </li>`)}</ol>`}
  </div>`;
}

/** One line for a task tool call (`ui.items` `tool:task_*`): the list itself is above the composer. */
export function TaskCallView({ it }: ItemProps): VNode {
  const t = it as ToolItem;
  const args = (t.args ?? {}) as { tasks?: unknown; id?: unknown; status?: unknown };
  const listed = ((t.details ?? {}) as { tasks?: unknown }).tasks;
  const tasks = Array.isArray(listed) ? (listed as Task[]) : null;
  let what: string;
  if (t.name === TASK_CREATE_TOOL) what = L(`добавлено: ${Array.isArray(args.tasks) ? args.tasks.length : 0}`, `added ${Array.isArray(args.tasks) ? args.tasks.length : 0}`);
  else if (t.name === TASK_UPDATE_TOOL) what = typeof args.id === 'number' ? `#${args.id}${typeof args.status === 'string' && Object.hasOwn(STATUS, args.status) ? ` → ${STATUS[args.status as keyof typeof STATUS]()}` : ''}` : '';
  else what = L('список', 'list');
  return html`<div class=${'tool task-call ' + t.status}><div class="tool-h">
    <span class="tool-st"><${Status} st=${t.status} /></span>
    <span class="tool-n">${L('Задачи', 'Tasks')}</span>
    <span class="tool-t">${what}</span>
    ${tasks && html`<span class="tool-d">${doneCount(tasks)}/${tasks.length}</span>`}
  </div></div>`;
}
