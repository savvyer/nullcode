/**
 * Unread sessions: a session whose turn settled while the user was not looking at it (another
 * session was active, or the window had no focus) stays unread until it is shown. Each function
 * returns the same set when nothing changes, so a signal holding it skips the update.
 */

/** Marks a session unread. */
export function markUnread(unread: ReadonlySet<string>, id: string): ReadonlySet<string> {
  return unread.has(id) ? unread : new Set(unread).add(id);
}

/** Marks a session read. */
export function markRead(unread: ReadonlySet<string>, id: string | null): ReadonlySet<string> {
  if (id === null || !unread.has(id)) return unread;
  const next = new Set(unread);
  next.delete(id);
  return next;
}

/**
 * Drops ids of sessions that no longer exist.
 * @param known Ids in the session list.
 */
export function pruneUnread(unread: ReadonlySet<string>, known: { has(id: string): boolean }): ReadonlySet<string> {
  for (const id of unread) if (!known.has(id)) return new Set([...unread].filter((x) => known.has(x)));
  return unread;
}
