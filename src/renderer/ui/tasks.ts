/**
 * Task list UI (feature `tasks`): the list above the composer and one line per task tool call in
 * the chat. The list of a view comes from the `tasks` service.
 */
import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { allDone, TASK_CREATE_TOOL, TASK_UPDATE_TOOL, type Task } from '../../shared/tasks.ts';
import { L } from '../i18n.ts';
import type { ToolItem } from '../logic/transcript.ts';
import { svc } from '../ctx.ts';
import type { ComposerSlotProps, ItemProps } from '../types.ts';
import { I, IC } from './icons.ts';
import { Status } from './widgets.ts';

const done = (tasks: readonly Task[]): number => tasks.filter((t) => t.status === 'completed').length;

/** Above the composer while the session has unfinished tasks (`ui.composer`, place `above`). */
export function TaskListSlot({ s }: ComposerSlotProps): VNode | null {
  const tasks = svc('tasks')?.of(s).value ?? [];
  const [open, setOpen] = useState(true);
  if (allDone(tasks)) return null;
  return html`<div class="tasks">
    <button class="tasks-h" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${I} d=${IC.chev} cls=${open ? 'rot' : ''} />${L('Задачи', 'Tasks')} · ${done(tasks)}/${tasks.length}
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
  const tasks = ((t.details ?? {}) as { tasks?: Task[] }).tasks;
  let what: string;
  if (t.name === TASK_CREATE_TOOL) what = L(`добавлено: ${Array.isArray(args.tasks) ? args.tasks.length : 0}`, `added ${Array.isArray(args.tasks) ? args.tasks.length : 0}`);
  else if (t.name === TASK_UPDATE_TOOL) what = `#${String(args.id)}${typeof args.status === 'string' ? ` → ${args.status}` : ''}`;
  else what = L('список', 'list');
  return html`<div class=${'tool task-call ' + t.status}><div class="tool-h">
    <span class="tool-st"><${Status} st=${t.status} /></span>
    <span class="tool-n">${L('Задачи', 'Tasks')}</span>
    <span class="tool-t">${what}</span>
    ${tasks && html`<span class="tool-d">${done(tasks)}/${tasks.length}</span>`}
  </div></div>`;
}
