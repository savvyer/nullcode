/**
 * Paths inside a session's data folder (layout: src/shared/session-data.ts), for the main process
 * and the pi extensions. Joined with `path.join`, so they are native paths that compare equal, as
 * strings, to what pi and Node report; the renderer never builds them.
 */
import path from 'node:path';
import { SHA256_HEX, type CheckpointRecord } from '../shared/checkpoints.ts';
import { SESSION_DIR_ID } from '../shared/session-data.ts';

/**
 * The data folder of a session.
 * @param sessionsDir `<userData>/sessions`.
 * @param sessionId A session id; throws for anything else.
 */
export function sessionDataDir(sessionsDir: string, sessionId: string): string {
  if (!SESSION_DIR_ID.test(sessionId)) throw new Error('invalid session id');
  return path.join(sessionsDir, sessionId);
}

/**
 * Where the subagents of a top-level session keep their transcripts (pi-extensions/subagents.ts).
 * @param sessionsDir `<userData>/sessions`.
 * @param rootId Top-level session id; throws for anything else.
 */
export function subagentsDir(sessionsDir: string, rootId: string): string {
  return path.join(sessionDataDir(sessionsDir, rootId), 'subagents');
}

/**
 * Where a session's task list lives (src/shared/tasks.ts).
 * @param sessionsDir `<userData>/sessions`.
 * @param listId Top-level session id; throws for anything else.
 */
export function taskListFile(sessionsDir: string, listId: string): string {
  return path.join(sessionDataDir(sessionsDir, listId), 'tasks.json');
}

/**
 * Path of a checkpoint blob (src/shared/checkpoints.ts).
 * @param sessionsDir `<userData>/sessions`.
 * @param store Id of the session that stored it; throws for anything else.
 * @param hash sha256 hex of the content.
 */
export function blobFile(sessionsDir: string, store: string, hash: string): string {
  return path.join(sessionDataDir(sessionsDir, store), 'checkpoints', hash);
}

/**
 * Where a record's old content lives, after checking both names, since records come from session files.
 * @param sessionsDir `<userData>/sessions`.
 * @param record `store` and `before` of a checkpoint.
 * @returns The blob's path, or null when there is no valid blob reference.
 */
export function blobPath(sessionsDir: string, record: Pick<CheckpointRecord, 'store' | 'before'>): string | null {
  return record.before && SHA256_HEX.test(record.before) && SESSION_DIR_ID.test(record.store) ? blobFile(sessionsDir, record.store, record.before) : null;
}
