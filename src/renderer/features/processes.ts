import { signal } from '@preact/signals';
import { RESULT_MESSAGE, type ProcessSnapshot } from '../../shared/processes.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { store } from '../store.ts';
import { isLive, type ProcessesService, type SessionView } from '../types.ts';
import { IC } from '../ui/kit/index.ts';
import { showPanel } from '../ui/panels.ts';
import { PROCESSES_PANEL, ProcessesChip, ProcessesPanel, ProcessResultView, selectedProcess } from '../ui/processes.ts';
import { persist, toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function processes(ctx: Context): void {
  const lists = viewState(() => signal(new Map<string, ProcessSnapshot>()));
  /** Views with processes, by session id, so a stopped session's can be marked. */
  const withLists = new Map<string, SessionView>();
  const put = (view: SessionView, list: ProcessSnapshot[]) => {
    if (view.id) withLists.set(view.id, view);
    const next = new Map(lists(view).value);
    for (const p of list) next.set(p.id, p);
    lists(view).value = next;
  };
  /** The tab is open, in every session. */
  const tab = signal<boolean>(store.get('nc.processesTab', false));
  persist(tab, 'nc.processesTab');
  const show = (view: SessionView, id?: string) => {
    if (id) selectedProcess(view).value = id;
    tab.value = true;
    showPanel(view, PROCESSES_PANEL);
  };
  const service: ProcessesService = {
    of: lists,
    async stop(view, id) {
      const r = await call('processes.stop', { sessionId: view.id, id });
      if (r.ok) put(view, [r.value]);
      else toast(r.error);
    },
    show,
  };
  ctx.provide('processes', service);
  ctx.on('pi/event', ({ view, event }) => {
    if (event.type === 'processes') put(view, event.processes);
  });
  // The processes of a pi that stopped ended with it.
  onEvent('session.status', ({ sessionId, status }) => {
    const view = withLists.get(sessionId);
    if (!view || (status !== 'stopped' && status !== 'starting')) return;
    const now = Date.now();
    put(view, [...lists(view).value.values()].filter((p) => p.status === 'running').map((p) => ({ ...p, status: 'stopped', stoppedBy: 'quit', endedAt: now })));
  });
  // Reported before this view existed (a reloaded window): ask the process.
  ctx.on('session/activated', ({ view }) => {
    if (!isLive(view) || lists(view).value.size > 0) return;
    void call('processes.list', { sessionId: view.id }).then((r) => { if (r.ok && r.value.length) put(view, r.value); });
  });

  const label = T('Фоновые задачи', 'Background tasks');
  ctx.register('ui.panels', PROCESSES_PANEL, {
    label,
    icon: IC.pulse,
    order: 12,
    tabs: () => (tab.value ? [{ id: PROCESSES_PANEL, title: label }] : []),
    open: (s) => show(s),
    close: () => { tab.value = false; },
    component: ProcessesPanel,
  });
  ctx.register('ui.composer', 'processes', { place: 'above', order: 40, component: ProcessesChip });
  ctx.register('ui.items', `custom:${RESULT_MESSAGE}`, ProcessResultView);
}
