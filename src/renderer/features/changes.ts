import { signal } from '@preact/signals';
import { CHANGE_SCOPES, type ChangeScope } from '../../shared/changes.ts';
import { CHECKPOINT_ENTRY, REVERT_ENTRY } from '../../shared/checkpoints.ts';
import { call } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { reconcile, type ShownChanges } from '../logic/review.ts';
import { store } from '../store.ts';
import type { ChangesService, LiveView, SessionView } from '../types.ts';
import { ChangesPanel } from '../ui/changes.ts';
import { IC } from '../ui/kit/index.ts';
import { isShown, showPanel } from '../ui/panels.ts';
import { closePanel, comboLabel, persist } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

const PANEL = 'diff';
const SHORTCUT = 'mod+shift+d';
/** Focus comes often, and each read runs several git commands. */
const FOCUS_RELOAD_MS = 2000;

export function changes(ctx: Context): void {
  const sessions = ctx.need('sessions');
  const saved = store.get<string>('nc.changesScope', 'session');
  const scope = signal<ChangeScope>(CHANGE_SCOPES.find((s) => s === saved) ?? 'session');
  persist(scope, 'nc.changesScope');
  const shown = viewState(() => signal<ShownChanges | null>(null));
  /** One list at a time: what asks meanwhile gets the answer of one more, made after it. */
  const reading = viewState(() => ({ now: null as Promise<void> | null, again: false, at: 0 }));
  /** The views whose panel is on screen, with the refresh that is due: only those follow the files. */
  const watched = new Map<LiveView, ReturnType<typeof setTimeout> | undefined>();

  const read = async (v: LiveView) => {
    const state = reading(v);
    do {
      state.again = false;
      state.at = Date.now();
      const asked = scope.value;
      const result = await call('changes.list', { sessionId: v.id, scope: asked });
      shown(v).value = reconcile(shown(v).value, { scope: asked, result });
    } while (state.again);
  };
  const svc: ChangesService = {
    scope,
    shown,
    refresh(v) {
      if (watched.has(v)) {
        clearTimeout(watched.get(v));
        watched.set(v, undefined);
      }
      const state = reading(v);
      if (state.now) state.again = true;
      else state.now = read(v).finally(() => { state.now = null; });
      return state.now;
    },
    watch(v) {
      watched.set(v, undefined);
      return () => {
        clearTimeout(watched.get(v));
        watched.delete(v);
      };
    },
  };
  ctx.provide('changes', svc);

  const soon = (v: LiveView) => {
    if (!watched.has(v)) return;
    clearTimeout(watched.get(v));
    watched.set(v, setTimeout(() => void svc.refresh(v), 200));
  };
  ctx.on('pi/event', ({ view, event }) => {
    // The last turn begins with the user's message.
    if (event.type === 'message_end' && event.message.role === 'user' && scope.value === 'turn') soon(view);
    if (event.type !== 'entry_appended') return;
    const entry = event.entry;
    if (entry.type === 'custom' && 'customType' in entry && (entry.customType === CHECKPOINT_ENTRY || entry.customType === REVERT_ENTRY)) soon(view);
  });
  ctx.on('turn/settled', ({ view }) => soon(view));
  // Not the agent's edits: listing them starts a pi that stopped while idle.
  const usesGit = () => scope.value !== 'turn' && scope.value !== 'session';
  window.addEventListener('focus', () => { if (usesGit()) for (const v of watched.keys()) if (Date.now() - reading(v).at > FOCUS_RELOAD_MS) soon(v); });

  /** The tab is open, in every session. */
  const tab = signal<boolean>(store.get('nc.changesTab', false));
  persist(tab, 'nc.changesTab');
  const label = T('Изменения', 'Changes');
  const open = (s: SessionView) => {
    tab.value = true;
    showPanel(s, PANEL);
  };
  ctx.register('ui.panels', PANEL, {
    label,
    icon: IC.diff,
    order: 10,
    tabs: () => (tab.value ? [{ id: PANEL, title: label, tip: comboLabel(SHORTCUT) }] : []),
    open,
    close: () => { tab.value = false; },
    component: ChangesPanel,
  });
  ctx.register('ui.keys', 'changes', {
    combo: SHORTCUT,
    run: (e) => {
      e.preventDefault();
      const s = sessions.active.value;
      if (isShown(s, PANEL)) closePanel();
      else open(s);
      return true;
    },
  });
}
