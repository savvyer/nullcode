import { html } from 'htm/preact';
import type { VNode } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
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
  const list = useRef<HTMLOListElement>(null);
  const current = (tasks.find((t) => t.status === 'in_progress') ?? tasks.find((t) => t.status !== 'completed'))?.id;
  // Only the list scrolls, which `scrollIntoView` does not promise; between two tasks the user may look around in it.
  useLayoutEffect(() => {
    const ol = list.current;
    const row = ol?.querySelector('[data-current]');
    if (ol && row) ol.scrollTop += row.getBoundingClientRect().top - ol.getBoundingClientRect().top - (ol.clientHeight - row.clientHeight) / 2;
  }, [open, current]);
  return html`<div class="tasks">
    <button class="tasks-h" aria-expanded=${open} onClick=${() => setOpen(!open)}>
      <${I} d=${IC.chev} cls=${open ? 'rot' : ''} />${L('Задачи', 'Tasks')} · ${doneCount(tasks)}/${tasks.length}
    </button>
    ${open && html`<ol class="tasks-l" ref=${list}>${tasks.map((t) => html`<li key=${t.id} class=${'task ' + t.status} data-current=${t.id === current ? '' : undefined}>
      <span class="task-st">${t.status === 'completed' ? html`<${I} d=${IC.check} />` : html`<span class="task-o"></span>`}</span>
      <span class="task-s">${t.subject}</span>
      ${t.owner && html`<span class="task-w">${t.owner}</span>`}
    </li>`)}</ol>`}
  </div>`;
}
