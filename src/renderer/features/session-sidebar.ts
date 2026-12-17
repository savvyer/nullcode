import { effect, signal } from '@preact/signals';
import { T } from '../i18n.ts';
import { markRead, markUnread, pruneUnread } from '../logic/unread.ts';
import { IC } from '../ui/kit/index.ts';
import { SearchModal } from '../ui/modals.ts';
import { MOD, persist, searchOpen } from '../ui/state.ts';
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
  const unread = signal<ReadonlySet<string>>(new Set(store.get<string[]>(UNREAD_KEY, [])));
  persist(unread, UNREAD_KEY, (set) => [...set]);
  ctx.provide('unread', { has: (id) => unread.value.has(id) });
  const settled = (id: string) => {
    // `turn/settled` comes after an async rebuild, by which time the session may be deleted.
    if (!sessions.byId.value.has(id)) return;
    if (id !== sessions.activeId.value || !document.hasFocus()) unread.value = markUnread(unread.value, id);
  };
  ctx.on('turn/settled', ({ view }) => settled(view.id));
  ctx.on('session/crashed', ({ view }) => settled(view.id));
  ctx.on('session/activated', ({ view }) => { unread.value = markRead(unread.value, view.id); });
  window.addEventListener('focus', () => { unread.value = markRead(unread.value, sessions.activeId.value); });
  effect(() => {
    const known = sessions.byId.value;
    if (sessions.listed.value) unread.value = pruneUnread(unread.peek(), known);
  });
}
