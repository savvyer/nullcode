import { signal } from '@preact/signals';
import type { CheckpointContent } from '../../shared/api.ts';
import { CHECKPOINT_ENTRY, REVERT_ENTRY, type CheckpointInfo } from '../../shared/checkpoints.ts';
import { call } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { store } from '../store.ts';
import { type CheckpointsService, type LiveView } from '../types.ts';
import { ChangesPanel } from '../ui/changes.ts';
import { IC } from '../ui/kit/index.ts';
import { showPanel } from '../ui/panels.ts';
import { persist } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

/** Old file contents kept for the changes panel (most recently used last). */
const CONTENT_CACHE = 20;

export function changes(ctx: Context): void {
  const lists = viewState(() => signal<CheckpointInfo[] | null>(null));
  const contents = new Map<string, CheckpointContent>();
  const timers = new Map<LiveView, ReturnType<typeof setTimeout>>();
  const svc: CheckpointsService = {
    list: lists,
    async refresh(v) {
      const r = await call('checkpoints.list', { sessionId: v.id });
      if (r.ok) lists(v).value = r.value;
    },
    revert: (v, path, force) => call('checkpoints.revert', { sessionId: v.id, path, ...(force ? { force: true } : {}) }),
    async content(v, checkpointId) {
      const known = contents.get(checkpointId);
      if (known) {
        contents.delete(checkpointId);
        contents.set(checkpointId, known);
        return { ok: true, value: known };
      }
      const r = await call('checkpoints.content', { sessionId: v.id, checkpointId });
      if (r.ok) {
        contents.set(checkpointId, r.value);
        for (const old of contents.keys()) {
          if (contents.size <= CONTENT_CACHE) break;
          contents.delete(old);
        }
      }
      return r;
    },
  };
  ctx.provide('checkpoints', svc);
  const soon = (v: LiveView) => {
    if (lists(v).value === null) return;
    clearTimeout(timers.get(v));
    timers.set(v, setTimeout(() => void svc.refresh(v), 200));
  };
  ctx.on('pi/event', ({ view, event }) => {
    if (event.type !== 'entry_appended') return;
    const entry = event.entry;
    if (entry.type === 'custom' && 'customType' in entry && (entry.customType === CHECKPOINT_ENTRY || entry.customType === REVERT_ENTRY)) soon(view);
  });
  ctx.on('turn/settled', ({ view }) => soon(view));

  /** The tab is open, in every session. */
  const tab = signal<boolean>(store.get('nc.changesTab', false));
  persist(tab, 'nc.changesTab');
  const label = T('Изменения', 'Changes');
  ctx.register('ui.panels', 'diff', {
    label,
    icon: IC.diff,
    order: 10,
    tabs: () => (tab.value ? [{ id: 'diff', title: label }] : []),
    open: (s) => {
      tab.value = true;
      showPanel(s, 'diff');
    },
    close: () => { tab.value = false; },
    component: ChangesPanel,
  });
}
