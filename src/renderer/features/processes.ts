import { signal } from '@preact/signals';
import { MAX_ENDED, RESULT_MESSAGE, type ProcessSnapshot } from '../../shared/processes.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { store } from '../store.ts';
import { isLive, type ProcessesService, type SessionView } from '../types.ts';
import { IC } from '../ui/kit/index.ts';
import { showPanel } from '../ui/panels.ts';
import { BackgroundActions, BackgroundChip, BackgroundPanel, BACKGROUND_PANEL, openProcess } from '../ui/background.ts';
import { ProcessResultView } from '../ui/processes.ts';
import { persist, toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function processes(ctx: Context): void {
  const lists = viewState(() => signal(new Map<string, ProcessSnapshot>()));
  /** Views with processes, by session id. */
  const withLists = new Map<string, SessionView>();
  /** Ended ones of an earlier pi stay, up to as many as pi keeps. */
  const put = (view: SessionView, list: ProcessSnapshot[]) => {
    if (view.id) withLists.set(view.id, view);
    const next = new Map(lists(view).value);
    for (const p of list) next.set(p.id, p);
    const ended = [...next.values()].filter((p) => p.status !== 'running').sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    for (const p of ended.slice(0, Math.max(0, ended.length - MAX_ENDED))) next.delete(p.id);
    lists(view).value = next;
  };
  /** The tab is open, in every session. */
  const tab = signal<boolean>(store.get('nc.processesTab', false));
  persist(tab, 'nc.processesTab');
  const show = (view: SessionView, id?: string) => {
    if (id) openProcess(view).value = id;
    tab.value = true;
    showPanel(view, BACKGROUND_PANEL);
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
  // A session whose pi went on to another one (fork, clone) took its running processes along; when
  // pi itself ended, the host already reported them ended.
  onEvent('session.status', ({ sessionId, status }) => {
    const view = withLists.get(sessionId);
    if (!view || status !== 'stopped') return;
    withLists.delete(sessionId);
    lists(view).value = new Map([...lists(view).value].filter(([, p]) => p.status !== 'running'));
  });
  // Reported before this view existed (a reloaded window): ask the process.
  ctx.on('session/activated', ({ view }) => {
    if (!isLive(view) || lists(view).value.size > 0) return;
    void call('processes.list', { sessionId: view.id }).then((r) => { if (r.ok && r.value.length) put(view, r.value); });
  });

  const label = T('Фоновые задачи', 'Background tasks');
  ctx.register('ui.panels', BACKGROUND_PANEL, {
    label,
    icon: IC.pulse,
    order: 12,
    tabs: () => (tab.value ? [{ id: BACKGROUND_PANEL, title: label }] : []),
    open: (s) => show(s),
    close: () => { tab.value = false; },
    component: BackgroundPanel,
    actions: BackgroundActions,
  });
  ctx.register('ui.composer', 'processes', { place: 'above', order: 40, component: BackgroundChip });
  ctx.register('ui.items', `custom:${RESULT_MESSAGE}`, ProcessResultView);
}
