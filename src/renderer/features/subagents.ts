import { signal } from '@preact/signals';
import type { Result } from '../../shared/errors.ts';
import { RESULT_MESSAGE, type SubagentSnapshot } from '../../shared/subagents.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { isLive, type LiveView, type SessionView, type SubagentsService } from '../types.ts';
import { IC } from '../ui/kit/index.ts';
import { openSubagent, SUBAGENT_PANEL, SubagentCard, SubagentPanel, SubagentResultView } from '../ui/subagents.ts';
import { toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function subagents(ctx: Context): void {
  const snaps = viewState(() => signal(new Map<string, SubagentSnapshot>()));
  /** Shown views, by session id, and those of them whose pi was asked for the subagents it knows. */
  const shown = new Map<string, LiveView>();
  const asked = new Set<string>();
  const put = (view: SessionView, list: SubagentSnapshot[]) => {
    const next = new Map(snaps(view).value);
    for (const s of list) next.set(s.id, s);
    snaps(view).value = next;
  };
  const apply = (view: SessionView, r: Result<SubagentSnapshot>) => {
    if (r.ok) put(view, [r.value]);
    else toast(r.error);
    return r.ok;
  };
  const service: SubagentsService = {
    of: snaps,
    async stop(view, id) {
      apply(view, await call('subagents.stop', { sessionId: view.id, id }));
    },
    async send(view, id, message) {
      return apply(view, await call('subagents.send', { sessionId: view.id, id, message }));
    },
  };
  ctx.provide('subagents', service);
  ctx.on('pi/event', ({ view, event }) => {
    if (event.type === 'subagent') put(view, [event.snapshot]);
  });
  const ask = (view: LiveView) => {
    if (asked.has(view.id)) return;
    asked.add(view.id);
    void call('subagents.list', { sessionId: view.id }).then((r) => {
      // What is known already came with events, which may be newer.
      if (r.ok) put(view, r.value.filter((x) => !snaps(view).value.has(x.id)));
      else asked.delete(view.id);
    });
  };
  onEvent('session.status', ({ sessionId, status }) => {
    const view = shown.get(sessionId);
    if (!view) return;
    // A new pi finds the subagents of earlier ones again, and one that had started before this view its own.
    if (status !== 'stopped' && status !== 'starting') return ask(view);
    asked.delete(sessionId);
    // They ended with their pi; their transcripts stay.
    const running = [...snaps(view).value.values()].filter((x) => x.status === 'running');
    if (running.length > 0) put(view, running.map((x) => ({ ...x, status: 'stopped', activity: null, queued: [], endedAt: Date.now() })));
  });
  ctx.on('session/activated', ({ view }) => {
    if (!isLive(view)) return;
    shown.set(view.id, view);
    if (view.status.value !== 'stopped' && view.status.value !== 'starting') ask(view);
  });
  ctx.register('ui.items', 'tool:subagent', SubagentCard);
  ctx.register('ui.items', `custom:${RESULT_MESSAGE}`, SubagentResultView);
  const label = T('Субагент', 'Subagent');
  ctx.register('ui.panels', SUBAGENT_PANEL, {
    label,
    icon: IC.term,
    order: 15,
    tabs: (s) => {
      const o = openSubagent(s).value;
      return o ? [{ id: SUBAGENT_PANEL, title: o.title || label }] : [];
    },
    close: (s) => { openSubagent(s).value = null; },
    component: SubagentPanel,
  });
}
