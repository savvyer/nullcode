/**
 * Paths inside a session's data folder (layout: src/shared/session-data.ts), for the main process
 * and the pi extensions. Joined with `path.join`, so they are native paths that compare equal, as
 * strings, to what pi and Node report; the renderer never builds them.
 */
import path from 'node:path';
import { SHA256_HEX } from '../shared/checkpoints.ts';
import { SESSION_DIR_ID } from '../shared/session-data.ts';

export function sessionDataDir(sessionsDir: string, sessionId: string): string {
  if (!SESSION_DIR_ID.test(sessionId)) throw new Error('invalid session id');
  return path.join(sessionsDir, sessionId);
}

export function subagentsDir(sessionsDir: string, rootId: string): string {
  return path.join(sessionDataDir(sessionsDir, rootId), 'subagents');
}

export function taskListFile(sessionsDir: string, listId: string): string {
  return path.join(sessionDataDir(sessionsDir, listId), 'tasks.json');
}

export function processLogFile(sessionsDir: string, sessionId: string, processId: string): string {
  return path.join(sessionDataDir(sessionsDir, sessionId), 'processes', `${processId}.log`);
}

export function blobsDir(sessionsDir: string, store: string): string {
  return path.join(sessionDataDir(sessionsDir, store), 'checkpoints');
}

export function blobFile(sessionsDir: string, store: string, hash: string): string {
  return path.join(blobsDir(sessionsDir, store), hash);
}

/** Checks both names, since records come from session files. */
export function blobPath(sessionsDir: string, store: string, hash: string | null): string | null {
  return hash && SHA256_HEX.test(hash) && SESSION_DIR_ID.test(store) ? blobFile(sessionsDir, store, hash) : null;
}
