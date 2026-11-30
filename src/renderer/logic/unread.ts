/** Unread: a turn settled while the session was not shown. Each function returns the same set when nothing changes, so a signal holding it skips the update. */

export function markUnread(unread: ReadonlySet<string>, id: string): ReadonlySet<string> {
  return unread.has(id) ? unread : new Set(unread).add(id);
}

export function markRead(unread: ReadonlySet<string>, id: string | null): ReadonlySet<string> {
  if (id === null || !unread.has(id)) return unread;
  const next = new Set(unread);
  next.delete(id);
  return next;
}

export function pruneUnread(unread: ReadonlySet<string>, known: { has(id: string): boolean }): ReadonlySet<string> {
  for (const id of unread) if (!known.has(id)) return new Set([...unread].filter((x) => known.has(x)));
  return unread;
}
