import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useState } from 'preact/hooks';
import { allDone, doneCount, type Task } from '../../shared/tasks.ts';
import { L } from '../i18n.ts';
import { svc } from '../ctx.ts';
import type { ComposerSlotProps } from '../types.ts';
import { I, IC } from './kit/index.ts';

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
    ${open && html`<ol class="tasks-l">${tasks.map((t) => html`<li key=${t.id} class=${'task ' + t.status}>
      <span class="task-st">${t.status === 'completed' ? html`<${I} d=${IC.check} />` : t.status === 'in_progress' ? html`<span class="spin"></span>` : html`<span class="task-o"></span>`}</span>
      <span class="task-s">${t.subject}</span>
      ${t.owner && html`<span class="task-w">${t.owner}</span>`}
    </li>`)}</ol>`}
  </div>`;
}
