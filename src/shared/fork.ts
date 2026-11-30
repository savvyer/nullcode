/**
 * "Branch from here" on top of pi's RPC, and the active-branch walk the main
 * process, the renderer and the mock share. pi forks only at user messages: the new file holds the
 * history before that message and pi returns its text for re-editing. Under an assistant reply
 * nullcode forks at the next user message on the active branch, so the branch ends with that reply
 * (and the rest of its turn); when no user message follows, it clones the whole branch. Pure.
 */
import type { AppError } from './errors.ts';
import type { SessionEntry } from './pi-types.ts';

export type ForkPlan =
  | { mode: 'fork'; entryId: string; prefill: boolean }
  | { mode: 'clone' }
  | { mode: 'error'; error: AppError };

export function activeBranch<T extends { id: string; parentId: string | null }>(entries: Iterable<T>, leafId: string | null): T[] {
  const byId = new Map<string, T>();
  for (const e of entries) byId.set(e.id, e);
  const branch: T[] = [];
  const seen = new Set<string>();
  for (let e = leafId ? byId.get(leafId) : undefined; e && !seen.has(e.id); e = e.parentId ? byId.get(e.parentId) : undefined) {
    seen.add(e.id);
    branch.push(e);
  }
  return branch.reverse();
}

function role(entry: SessionEntry): string | null {
  if (entry.type !== 'message') return null;
  const message = (entry as { message?: { role?: unknown } }).message;
  return typeof message?.role === 'string' ? message.role : null;
}

export function planFork(entries: SessionEntry[], leafId: string | null, targetId: string): ForkPlan {
  const branch = activeBranch(entries, leafId);
  const index = branch.findIndex((e) => e.id === targetId);
  if (index < 0) return { mode: 'error', error: { code: 'not-found', message: `entry ${targetId} is not on the active branch` } };
  const target = branch[index]!;
  const targetRole = role(target);
  if (targetRole === 'user') return { mode: 'fork', entryId: target.id, prefill: true };
  if (targetRole !== 'assistant') return { mode: 'error', error: { code: 'invalid-argument', message: `entry ${targetId} is not a user or assistant message` } };
  const nextUser = branch.slice(index + 1).find((e) => role(e) === 'user');
  return nextUser ? { mode: 'fork', entryId: nextUser.id, prefill: false } : { mode: 'clone' };
}
