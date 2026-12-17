/**
 * Unread: a turn settled while the session was not shown. The value is when the user last saw the
 * session (epoch ms), which tells the new messages after the window is loaded again. Each function
 * returns the same map when nothing changes, so a signal holding it skips the update.
 */
import { activeBranch } from '../../shared/fork.ts';
import type { EntryLog, Item } from './transcript.ts';

export type Unread = ReadonlyMap<string, number>;

/** The stored form; versions up to 0.7.1 stored only the ids. */
export function loadUnread(stored: unknown): Unread {
  if (!Array.isArray(stored)) return new Map();
  return new Map(stored.flatMap((x): Array<[string, number]> => (typeof x === 'string' ? [[x, Number.MAX_SAFE_INTEGER]] : Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'number' ? [[x[0], x[1]]] : [])));
}

/** @param seenAt Kept from the first unread turn when there are several. */
export function markUnread(unread: Unread, id: string, seenAt: number): Unread {
  return unread.has(id) ? unread : new Map(unread).set(id, seenAt);
}

export function markRead(unread: Unread, id: string | null): Unread {
  if (id === null || !unread.has(id)) return unread;
  const next = new Map(unread);
  next.delete(id);
  return next;
}

export function pruneUnread(unread: Unread, known: { has(id: string): boolean }): Unread {
  for (const id of unread.keys()) if (!known.has(id)) return new Map([...unread].filter(([x]) => known.has(x)));
  return unread;
}

/** What the agent made, so it can be new to the user: not their own messages and choices. */
const isNews = (i: Item): boolean => i.kind !== 'user' && i.kind !== 'notice' && i.kind !== 'ext-ui';

/** How many items the user has seen who leaves now: one that is still being written goes on without them. */
export function seenItems(items: readonly Item[]): number {
  const last = items.at(-1);
  const growing = (last?.kind === 'text' && last.streaming) || (last?.kind === 'thinking' && last.live);
  return items.length - (growing ? 1 : 0);
}

/** Id of the first new item from index `from` on. */
export function firstNew(items: readonly Item[], from: number): string | null {
  return items.slice(from).find(isNews)?.id ?? null;
}

/** Id of the first new item that was saved after `seenAt`, in a transcript built from `log`. */
export function firstNewSince(items: readonly Item[], log: EntryLog, seenAt: number): string | null {
  const fresh = new Set<string>();
  const calls = new Set<string>();
  for (const entry of activeBranch(log.entries, log.leafId)) {
    if (!(Date.parse(entry.timestamp) > seenAt)) continue;
    fresh.add(entry.id);
    const message = (entry as { message?: { role?: unknown; content?: unknown } }).message;
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content as Array<{ type?: unknown; id?: unknown }>) if (block.type === 'toolCall') calls.add(String(block.id));
  }
  return items.find((i) => isNews(i) && (i.kind === 'tool' ? calls.has(i.toolCallId) : fresh.has(i.id.split(':')[1] ?? '')))?.id ?? null;
}

/**
 * The same place in a rebuilt transcript, whose items have other ids. Both hold the same news in
 * the same order up to their ends, except for what a rebuild drops: cards the app added itself
 * (errors), and blocks that stayed empty.
 */
export function carryNew(old: readonly Item[], next: readonly Item[], id: string | null): string | null {
  if (id === null) return null;
  const saved = (items: readonly Item[]) => items.filter((i) => isNews(i) && i.kind !== 'error' && !((i.kind === 'text' || i.kind === 'thinking') && !i.text));
  if (next.some((i) => i.id === id)) return id;
  const at = old.findIndex((i) => i.id === id);
  if (at < 0) return null;
  const behind = saved(old.slice(at)).length;
  // A reply that is nothing but an error.
  if (behind === 0) return next.findLast((i) => i.kind === 'error')?.id ?? null;
  return saved(next).at(-behind)?.id ?? null;
}
