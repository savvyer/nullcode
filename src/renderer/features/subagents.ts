import { signal } from '@preact/signals';
import type { SessionRunStatus } from '../../shared/api.ts';
import type { Result } from '../../shared/errors.ts';
import { RESULT_MESSAGE, type SubagentSnapshot } from '../../shared/subagents.ts';
import { call, onEvent } from '../bridge.ts';
import { svc, viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { isLive, type SessionView, type SubagentsService } from '../types.ts';
import { IC } from '../ui/kit/index.ts';
import { openSubagent, SUBAGENT_PANEL, SubagentCard, SubagentPanel, SubagentResultView } from '../ui/subagents.ts';
import { toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function subagents(ctx: Context): void {
  const snaps = viewState(() => signal(new Map<string, SubagentSnapshot>()));
  /** Views with snapshots, by session id, until their pi stops. */
  const withSnaps = new Map<string, SessionView>();
  /** Sessions whose pi was asked for the subagents it knows. */
  const asked = new Set<string>();
  const put = (view: SessionView, list: SubagentSnapshot[]) => {
    if (view.id) withSnaps.set(view.id, view);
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
  /** Once per pi, when the session is on screen and its pi is up. */
  const ask = (view: SessionView, status: SessionRunStatus) => {
    if (!isLive(view) || status === 'stopped' || status === 'starting' || asked.has(view.id)) return;
    asked.add(view.id);
    const before = snaps(view).value;
    void call('subagents.list', { sessionId: view.id }).then((r) => {
      // An event that came meanwhile may be newer. What an earlier pi told is kept while it still holds: it has the times, which a file does not give.
      const news = (x: SubagentSnapshot) => {
        const known = snaps(view).value.get(x.id);
        return !known || (known === before.get(x.id) && known.status !== x.status);
      };
      if (r.ok) put(view, r.value.filter(news));
      else asked.delete(view.id);
    });
  };
  onEvent('session.status', ({ sessionId, status }) => {
    // A new pi finds the subagents of earlier ones again.
    const { active } = svc('sessions');
    if (active.value.id === sessionId) ask(active.value, status);
    if (status !== 'stopped' && status !== 'starting') return;
    asked.delete(sessionId);
    const view = withSnaps.get(sessionId);
    if (!view) return;
    // They ended with their pi; their transcripts stay.
    const running = [...snaps(view).value.values()].filter((x) => x.status === 'running');
    if (running.length > 0) put(view, running.map((x) => ({ ...x, status: 'stopped', activity: null, queued: [], endedAt: Date.now() })));
    withSnaps.delete(sessionId);
  });
  ctx.on('session/activated', ({ view }) => ask(view, view.status.value));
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
