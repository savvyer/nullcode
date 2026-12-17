/**
 * What the user has seen of each session: the unread dot and the "New" line in the chat. Both rest
 * on one fact, the time the user last looked, so the line is found again after any rebuild of the
 * transcript and after the window is loaded again. Only items of a running turn, which have no saved
 * time yet, are told by their position.
 */
import { effect, signal, type Signal } from '@preact/signals';
import { viewState } from '../ctx.ts';
import type { Context } from '../kernel.ts';
import type { Item } from '../logic/transcript.ts';
import { firstNew, firstNewSince, loadUnread, markRead, markUnread, pruneUnread, seenItems, type Unread } from '../logic/unread.ts';
import { store } from '../store.ts';
import type { SessionView } from '../types.ts';
import { persist } from '../ui/state.ts';

const UNREAD_KEY = 'nc.unread';

interface Seen {
  /** When the user left (epoch ms); null while they look at the session. */
  leftAt: number | null;
  /** Items they had seen then, or the transcript had when it was last rebuilt. */
  items: number;
  /** The line stands above what came after this time; null for no line. */
  since: number | null;
  /** Id of the item the line is above. */
  line: Signal<string | null>;
}

export function seen(ctx: Context): void {
  const sessions = ctx.need('sessions');
  const unread = signal<Unread>(loadUnread(store.get<unknown>(UNREAD_KEY, [])));
  persist(unread, UNREAD_KEY, (map) => [...map]);
  const of = viewState((): Seen => ({ leftAt: null, items: 0, since: null, line: signal(null) }));
  ctx.provide('seen', { unread: (id) => unread.value.has(id), line: (view) => of(view).line });

  const loadedAt = Date.now();
  /** The session on the screen; the user looks at it while the window has the focus. */
  let shown: SessionView | null = null;
  const looking = (view: SessionView) => view === shown && document.hasFocus();

  const leave = (view: SessionView, at: number, items: readonly Item[] = view.t.value.items) => {
    const s = of(view);
    if (s.leftAt !== null) return;
    // Left before its messages were there to see: they are as new as before.
    s.leftAt = view.loaded.value ? at : s.since ?? at;
    s.items = seenItems(items);
  };

  ctx.on('items/added', ({ view, before, at }) => {
    const s = of(view);
    // Normally known by now; a session never opened has not been seen since the window was loaded.
    if (!looking(view)) leave(view, view === shown ? at : loadedAt, before);
    if (s.leftAt === null || (s.since === s.leftAt && s.line.value !== null)) return;
    const id = firstNew(view.t.value.items, s.items);
    if (id === null) return;
    s.since = s.leftAt;
    s.line.value = id;
  });
  ctx.on('items/rebuilt', ({ view, log }) => {
    const s = of(view);
    const { items } = view.t.value;
    const find = (since: number | null) => (since === null ? null : firstNewSince(items, log, since));
    const fresh = find(s.leftAt);
    if (fresh !== null) s.since = s.leftAt;
    s.line.value = fresh ?? find(s.since);
    s.items = items.length;
  });

  const settled = (view: SessionView) => {
    // `turn/settled` comes after an async rebuild, by which time the session may be deleted.
    if (view.id === null || !sessions.byId.value.has(view.id)) return;
    if (!looking(view)) unread.value = markUnread(unread.value, view.id, of(view).leftAt ?? Date.now());
  };
  ctx.on('turn/settled', ({ view }) => settled(view));
  ctx.on('session/crashed', ({ view }) => settled(view));

  ctx.on('session/activated', ({ view }) => {
    if (shown && shown !== view) {
      const s = of(shown);
      leave(shown, Date.now());
      if (shown.loaded.value) {
        // What was new has been seen now.
        s.since = null;
        s.line.value = null;
      }
    }
    shown = view;
    const s = of(view);
    s.leftAt = null;
    const { id } = view;
    // Its items are not loaded yet: the line is found once they are.
    if (id !== null && !view.loaded.value) s.since ??= unread.value.get(id) ?? null;
    // Shown by a window in the background, which reports no blur.
    if (!document.hasFocus()) leave(view, Date.now());
    unread.value = markRead(unread.value, id);
  });
  // Whoever answers has read what is above.
  ctx.on('prompt/sent', ({ view }) => {
    const s = of(view);
    s.since = null;
    s.line.value = null;
  });
  window.addEventListener('blur', () => { if (shown) leave(shown, Date.now()); });
  window.addEventListener('focus', () => {
    if (!shown) return;
    of(shown).leftAt = null;
    unread.value = markRead(unread.value, shown.id);
  });
  effect(() => {
    const known = sessions.byId.value;
    if (sessions.listed.value) unread.value = pruneUnread(unread.peek(), known);
  });
}
