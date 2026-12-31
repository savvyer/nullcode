/**
 * Idle policy of pi processes: there is no limit on the
 * number of processes; a process that is not busy stops once it has been inactive for the
 * timeout and restarts from its session file on the next use. A busy process (a
 * running turn, compaction, a pending request) is never stopped. Pure: time is a parameter.
 */

export const IDLE_STOP_MS = 15 * 60_000;

/** Upper bound of one timer wait, so a changed clock is noticed within a minute. */
export const MAX_IDLE_WAIT_MS = 60_000;

export interface IdleCandidate {
  /** Clock time of the last use (a call on the session, a pi event, start). */
  lastActive: number;
  /** A turn runs, compaction runs, a request waits for pi, or a restart is pending. */
  busy: boolean;
}

export function idleExpired<T extends IdleCandidate>(candidates: readonly T[], now: number, timeoutMs: number): T[] {
  return candidates.filter((c) => !c.busy && now - c.lastActive >= timeoutMs);
}

/**
 * @returns Milliseconds (at most `MAX_IDLE_WAIT_MS`), or null without processes. Busy ones are
 *   checked again after the cap, since they become idle when their turn settles.
 */
export function nextIdleCheck(candidates: readonly IdleCandidate[], now: number, timeoutMs: number): number | null {
  if (candidates.length === 0) return null;
  let wait = MAX_IDLE_WAIT_MS;
  for (const c of candidates) if (!c.busy) wait = Math.min(wait, Math.max(0, c.lastActive + timeoutMs - now));
  return wait;
}
