import { signal } from '@preact/signals';
import { TASK_TOOLS, type Task } from '../../shared/tasks.ts';
import { call } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { TaskListSlot } from '../ui/tasks.ts';
import { HIDDEN } from '../ui/steps.ts';
import type { Context } from '../kernel.ts';

export function tasks(ctx: Context): void {
  const lists = viewState(() => signal<Task[]>([]));
  /** `fetched`: the file was asked for; `evented`: an event set the list, so a later file read is older. */
  const state = viewState(() => ({ fetched: false, evented: false }));
  ctx.provide('tasks', { of: lists });
  ctx.on('pi/event', ({ view, event }) => {
    if (event.type !== 'tasks') return;
    state(view).evented = true;
    lists(view).value = event.tasks;
  });
  // Once per view, from the file (a session that is not running, a reloaded window); events keep it current after that.
  ctx.on('session/activated', ({ view }) => {
    if (!view.id || state(view).fetched) return;
    state(view).fetched = true;
    void call('tasks.list', { sessionId: view.id }).then((r) => { if (r.ok && !state(view).evented) lists(view).value = r.value; });
  });
  ctx.register('ui.composer', 'tasks', { place: 'above', component: TaskListSlot });
  // The calls stay out of the chat: the list above the composer shows what they change.
  for (const tool of TASK_TOOLS) ctx.register('ui.items', `tool:${tool}`, HIDDEN);
}
