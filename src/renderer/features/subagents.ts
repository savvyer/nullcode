import { signal } from '@preact/signals';
import type { Result } from '../../shared/errors.ts';
import { RESULT_MESSAGE, type SubagentSnapshot } from '../../shared/subagents.ts';
import { call, onEvent } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { isLive, type SessionView, type SubagentsService } from '../types.ts';
import { IC } from '../ui/icons.ts';
import { openSubagent, SUBAGENT_PANEL, SubagentCard, SubagentPanel, SubagentResultView } from '../ui/subagents.ts';
import { toast } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

export function subagents(ctx: Context): void {
  const snaps = viewState(() => signal(new Map<string, SubagentSnapshot>()));
  /** Views with snapshots, by session id, so a stopped session's can be dropped. */
  const withSnaps = new Map<string, SessionView>();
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
  // Subagents live in the session's pi process: when it stops or restarts they are gone.
  onEvent('session.status', ({ sessionId, status }) => {
    const view = withSnaps.get(sessionId);
    if (view && (status === 'stopped' || status === 'starting')) {
      withSnaps.delete(sessionId);
      snaps(view).value = new Map();
    }
  });
  // Snapshots sent before this view existed (a reloaded window) come from the process.
  ctx.on('session/activated', ({ view }) => {
    if (!isLive(view) || snaps(view).value.size > 0) return;
    void call('subagents.list', { sessionId: view.id }).then((r) => { if (r.ok && r.value.length) put(view, r.value); });
  });
  ctx.register('ui.items', 'tool:subagent', SubagentCard);
  ctx.register('ui.items', `custom:${RESULT_MESSAGE}`, SubagentResultView);
  const label = T('Субагент', 'Subagent');
  ctx.register('ui.panels', SUBAGENT_PANEL, {
    label,
    icon: IC.term,
    order: 15,
    tabs: (s) => {
      const o = openSubagent.value;
      return o?.view === s ? [{ id: SUBAGENT_PANEL, title: o.title || label }] : [];
    },
    close: () => { openSubagent.value = null; },
    component: SubagentPanel,
  });
}
