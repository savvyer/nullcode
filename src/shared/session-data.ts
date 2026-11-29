/**
 * Where nullcode keeps what belongs to one session. Every session has, side by side in one flat
 * folder (`<userData>/sessions`, passed to pi as `--session-dir`, so pi's new sessions, forks and
 * clones land there too):
 *
 * - `<timestamp>_<id>.jsonl`: the transcript, written by pi;
 * - `<id>/`: everything else, written by nullcode's extensions: the task list (`taskListFile`,
 *   src/shared/tasks.ts), subagent transcripts (`subagentsDir`) and old file contents for revert
 *   (`blobFile`, src/shared/checkpoints.ts).
 *
 * Deleting a session removes both. A branch that reverts a change made before it branched off a
 * deleted session finds the old content gone, and revert reports that.
 *
 * Paths are joined with `/`, which Node accepts on every platform, so the renderer can import
 * this module. On Windows they mix separators (`C:\data\sessions/<id>/subagents`) and differ as
 * strings from the same path as pi or `path.join` report it: compare them only with `samePath`,
 * `pathKey` or `isPathInside` (src/main/fs-util.ts).
 */

/** Environment variable naming the folder for pi's extensions. */
export const SESSIONS_DIR_ENV = 'NULLCODE_SESSIONS_DIR';

/** A session id as a folder name: never `.`, `..` or a path. */
export const SESSION_DIR_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

/**
 * The data folder of a session.
 * @param sessionsDir `<userData>/sessions`.
 * @param sessionId A session id; throws for anything else.
 */
export function sessionDataDir(sessionsDir: string, sessionId: string): string {
  if (!SESSION_DIR_ID.test(sessionId)) throw new Error('invalid session id');
  return `${sessionsDir}/${sessionId}`;
}

/**
 * Where the subagents of a top-level session keep their transcripts (pi-extensions/subagents.ts).
 * @param sessionsDir `<userData>/sessions`.
 * @param rootId Top-level session id; throws for anything else.
 */
export function subagentsDir(sessionsDir: string, rootId: string): string {
  return `${sessionDataDir(sessionsDir, rootId)}/subagents`;
}
