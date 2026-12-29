/**
 * Where nullcode keeps what belongs to one session. Every session has, side by side in one flat
 * folder (`<userData>/sessions`, passed to pi as `--session-dir`, so pi's new sessions, forks and
 * clones land there too):
 *
 * - `<timestamp>_<id>.jsonl`: the transcript, written by pi;
 * - `<id>/`: everything else, written by nullcode's extensions: the task list (`taskListFile`),
 *   subagent transcripts (`subagentsDir`), logs of background processes (`processLogFile`) and old
 *   file contents for revert (`blobFile`).
 *
 * Deleting a session removes both. A branch that reverts a change made before it branched off a
 * deleted session finds the old content gone, and revert reports that.
 *
 * The paths themselves are built in src/main/session-paths.ts; this module holds what the renderer
 * may import too.
 */

/** Environment variable naming the folder for pi's extensions. */
export const SESSIONS_DIR_ENV = 'NULLCODE_SESSIONS_DIR';
/** Environment variable naming `<userData>/worktrees`, where the subagents extension makes subagent worktrees (src/main/worktrees.ts). */
export const WORKTREES_DIR_ENV = 'NULLCODE_WORKTREES_DIR';

/** A session id as a folder name: never `.`, `..` or a path. */
export const SESSION_DIR_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

/** The `custom` entry that marks a turn a crash cut off (pi-package/extensions/interrupted.ts). */
export const INTERRUPTED_ENTRY = 'nc-interrupted';
