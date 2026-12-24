import { signal } from '@preact/signals';
import { CHECKPOINT_ENTRY, REVERT_ENTRY } from '../../shared/checkpoints.ts';
import { call } from '../bridge.ts';
import { viewState } from '../ctx.ts';
import { T } from '../i18n.ts';
import { reconcile, refOf, type ChangeTarget, type ShownChanges } from '../logic/review.ts';
import { store } from '../store.ts';
import { isLive, type ChangesService, type LiveView, type SessionView } from '../types.ts';
import { toggleFind } from '../ui/changes-find.ts';
import { ChangesPanel } from '../ui/changes.ts';
import { IC } from '../ui/kit/index.ts';
import { isShown, showPanel } from '../ui/panels.ts';
import { closePanel, comboLabel, persist } from '../ui/state.ts';
import type { Context } from '../kernel.ts';

const PANEL = 'diff';
const SHORTCUT = 'mod+shift+d';
/** Focus comes often, and each read runs several git commands. */
const FOCUS_RELOAD_MS = 2000;
const SOON_MS = 200;
/** A command may have changed files, but most did not. */
const AFTER_COMMAND_MS = 1000;
/** Tools that change no file. */
const READERS = new Set(['read', 'grep', 'find', 'ls', 'web_search', 'web_fetch']);

export function changes(ctx: Context): void {
  const sessions = ctx.need('sessions');
  const target = viewState(() => signal<ChangeTarget>({ scope: 'branch', base: null }));
  const shown = viewState(() => signal<ShownChanges | null>(null));
  const defaultBase = viewState(() => signal(''));
  /** One list at a time: what asks meanwhile gets the answer of one more, made after it. */
  const reading = viewState(() => ({ now: null as Promise<void> | null, again: false, at: 0 }));
  /** The views whose panel is on screen, with the refresh that is due: only those follow the files. */
  const watched = new Map<LiveView, ReturnType<typeof setTimeout> | undefined>();

  const read = async (v: LiveView) => {
    const state = reading(v);
    do {
      state.again = false;
      state.at = Date.now();
      const t = target(v).value;
      const ref = refOf(t);
      const result = await call('changes.list', { sessionId: v.id, scope: t.scope, ...(ref === undefined ? {} : { ref }) });
      if (t.scope === 'branch' && !t.base && result.ok) defaultBase(v).value = result.value.base?.name ?? '';
      shown(v).value = reconcile(shown(v).value, { target: t, result });
    } while (state.again);
  };
  const svc: ChangesService = {
    target,
    shown,
    defaultBase,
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

  const soon = (v: LiveView, ms = SOON_MS) => {
    if (!watched.has(v)) return;
    clearTimeout(watched.get(v));
    watched.set(v, setTimeout(() => void svc.refresh(v), ms));
  };
  /** What pi lists itself: asking for it starts a pi that stopped while idle. */
  const asksPi = (v: LiveView) => {
    const last = shown(v).value?.result;
    return target(v).value.scope === 'session' || (last?.ok === true && last.value.scope === 'session');
  };
  ctx.on('pi/event', ({ view, event }) => {
    if (event.type === 'tool_execution_end' && !READERS.has(event.toolName) && !asksPi(view)) soon(view, AFTER_COMMAND_MS);
    if (event.type !== 'entry_appended') return;
    const entry = event.entry;
    if (entry.type === 'custom' && 'customType' in entry && (entry.customType === CHECKPOINT_ENTRY || entry.customType === REVERT_ENTRY)) soon(view);
  });
  ctx.on('turn/settled', ({ view }) => soon(view));
  // Nor in a sandbox, where git starts a container that stopped with its idle pi.
  window.addEventListener('focus', () => { for (const v of watched.keys()) if (!asksPi(v) && !sessions.summary(v.id)?.sandbox && Date.now() - reading(v).at > FOCUS_RELOAD_MS) soon(v); });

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
  ctx.register('ui.keys', 'changes-find', {
    combo: 'mod+f',
    run: (e) => {
      const s = sessions.active.value;
      if (!isShown(s, PANEL) || !isLive(s)) return false;
      e.preventDefault();
      toggleFind(s, true);
      return true;
    },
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
