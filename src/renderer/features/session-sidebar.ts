import { effect, signal } from '@preact/signals';
import { T } from '../i18n.ts';
import { loadUnread, markRead, markUnread, pruneUnread, type Unread } from '../logic/unread.ts';
import { IC } from '../ui/kit/index.ts';
import { SearchModal } from '../ui/modals.ts';
import { MOD, persist, searchOpen } from '../ui/state.ts';
import type { SessionView } from '../types.ts';
import { store } from '../store.ts';
import type { Context } from '../kernel.ts';

const UNREAD_KEY = 'nc.unread';

export function sessionSidebar(ctx: Context): void {
  ctx.register('ui.sidebar', 'search', { place: 'top', order: 20, label: T('Поиск', 'Search'), icon: IC.search, hint: `${MOD}K`, run: () => { searchOpen.value = true; } });
  ctx.register('ui.overlays', 'search', { order: 20, component: SearchModal });
  ctx.register('ui.keys', 'search', {
    combo: 'mod+k',
    run: (e) => {
      e.preventDefault();
      searchOpen.value = !searchOpen.value;
      return true;
    },
  });

  const sessions = ctx.need('sessions');
  const unread = signal<Unread>(loadUnread(store.get<unknown>(UNREAD_KEY, [])));
  persist(unread, UNREAD_KEY, (map) => [...map]);
  ctx.provide('unread', { has: (id) => unread.value.has(id) });
  const settled = ({ id, away }: SessionView) => {
    // `turn/settled` comes after an async rebuild, by which time the session may be deleted.
    if (id === null || !sessions.byId.value.has(id)) return;
    if (id !== sessions.activeId.value || !document.hasFocus()) unread.value = markUnread(unread.value, id, away.since);
  };
  ctx.on('turn/settled', ({ view }) => settled(view));
  ctx.on('session/crashed', ({ view }) => settled(view));
  ctx.on('session/activated', ({ view }) => {
    const seenAt = view.id === null ? undefined : unread.value.get(view.id);
    // Not loaded yet: the items that came before the window was loaded are found by their time.
    if (seenAt !== undefined && !view.loaded.value) Object.assign(view.away, { since: seenAt, find: true });
    unread.value = markRead(unread.value, view.id);
  });
  // Whoever answers has read what is above.
  ctx.on('prompt/sent', ({ view }) => {
    view.news.value = null;
    view.away.noted = false;
  });
  window.addEventListener('blur', () => sessions.watched(false));
  window.addEventListener('focus', () => {
    sessions.watched(true);
    unread.value = markRead(unread.value, sessions.activeId.value);
  });
  effect(() => {
    const known = sessions.byId.value;
    if (sessions.listed.value) unread.value = pruneUnread(unread.peek(), known);
  });
}
