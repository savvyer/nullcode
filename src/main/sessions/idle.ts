/**
 * Idle policy of pi processes: there is no limit on the
 * number of processes; a process that is not busy stops once it has been inactive for the
 * configured timeout and restarts from its session file on the next use. A busy process (a
 * running turn, compaction, a pending request) is never stopped. Pure: time is a parameter.
 */

/** Upper bound of one timer wait, so a changed clock or setting is noticed within a minute. */
export const MAX_IDLE_WAIT_MS = 60_000;

/** What the policy needs to know about one process. */
export interface IdleCandidate {
  /** Clock time of the last use (a call on the session, a pi event, start). */
  lastActive: number;
  /** A turn runs, compaction runs, a request waits for pi, or a restart is pending. */
  busy: boolean;
}

/**
 * Converts the setting to milliseconds.
 * @param minutes `idleStopMinutes` (0 = never).
 * @returns The timeout, or null when processes never stop.
 */
export function idleTimeoutMs(minutes: number): number | null {
  return minutes > 0 ? minutes * 60_000 : null;
}

/**
 * Processes to stop now.
 * @param candidates Running processes.
 * @param now Current clock time.
 * @param timeoutMs From `idleTimeoutMs`.
 * @returns The idle processes whose timeout has passed.
 */
export function idleExpired<T extends IdleCandidate>(candidates: readonly T[], now: number, timeoutMs: number | null): T[] {
  if (timeoutMs === null) return [];
  return candidates.filter((c) => !c.busy && now - c.lastActive >= timeoutMs);
}

/**
 * How long to wait before the next check.
 * @param candidates Running processes.
 * @param now Current clock time.
 * @param timeoutMs From `idleTimeoutMs`.
 * @returns Milliseconds (at most `MAX_IDLE_WAIT_MS`), or null when nothing can expire (no
 *   processes, or the timeout is off). Busy processes are checked again after the cap, since they
 *   become idle when their turn settles.
 */
export function nextIdleCheck(candidates: readonly IdleCandidate[], now: number, timeoutMs: number | null): number | null {
  if (timeoutMs === null || candidates.length === 0) return null;
  let wait = MAX_IDLE_WAIT_MS;
  for (const c of candidates) if (!c.busy) wait = Math.min(wait, Math.max(0, c.lastActive + timeoutMs - now));
  return wait;
}
