/**
 * Protocol between the checkpoints pi extension (pi-package/extensions/checkpoints.ts) and the main process.
 *
 * - The extension snapshots a file before `write`/`edit` and, after the tool ran, appends one
 *   `nc-checkpoint` custom entry per changed file (`CheckpointRecord`). Old content lives as blobs
 *   in `checkpoints/<sha256>` of the session's data folder (`blobFile`, src/main/session-paths.ts); entries
 *   keep the id of that session (`store`), so forks and clones (which copy entries) can take the
 *   blobs into their own folder when they start.
 * - The main process calls the extension's commands through src/shared/extension-rpc.ts:
 *   `/nc-checkpoints <nonce>` lists, `/nc-revert <nonce> <base64url JSON RevertRequest>` reverts.
 */

export const CHECKPOINT_ENTRY = 'nc-checkpoint';
export const REVERT_ENTRY = 'nc-revert';
export const LIST_COMMAND = 'nc-checkpoints';
export const REVERT_COMMAND = 'nc-revert';
/** Files larger than this are recorded without content and cannot be reverted. */
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
export const SHA256_HEX = /^[0-9a-f]{64}$/;
export interface CheckpointRecord {
  v: 1;
  /** Not the tool call id (which it was in nullcode 0.9 and older): some servers count those anew, and a revert must not find another file. */
  id: string;
  toolCallId: string;
  /** Set for calls issued by another tool (codemode scripts). */
  parentToolCallId?: string;
  tool: 'write' | 'edit';
  /** Absolute path as the tool resolved it. */
  path: string;
  /** Whether the file existed before the call; revert deletes it otherwise. */
  existed: boolean;
  /** sha256 hex of the old content in the blob store, or null when the file did not exist or was skipped. */
  before: string | null;
  /** sha256 hex of the content after the call, or null when the call deleted or did not create it. */
  after: string | null;
  /** Old size in bytes (0 when it did not exist). */
  size: number;
  /** Old content contains a NUL byte in its first 8 KiB. */
  binary: boolean;
  /** The session that made the change: its blob dir got `before` first. */
  store: string;
  /** Of a `write`: the lines it changed. Its call and result do not tell them; those of an `edit` do. */
  lines?: { added: number; removed: number };
  /** Why no snapshot was stored; such checkpoints cannot be reverted. */
  skipped?: 'too-large' | 'not-a-file' | 'unreadable';
  /** ISO time of the change. */
  timestamp: string;
}

export interface RevertRecord {
  v: 1;
  checkpointId: string;
  path: string;
  timestamp: string;
}

export interface CheckpointInfo extends CheckpointRecord {
  /** Path relative to the session cwd with `/` separators, or the absolute path when outside it. */
  relPath: string;
  reverted: boolean;
}

export interface RevertRequest {
  /** The file goes back to what it was before this checkpoint; its later changes are undone too. */
  checkpointId: string;
  /** Overwrite even if others changed the file since the checkpoint. */
  force?: boolean;
}

export type ListReply = { ok: true; checkpoints: CheckpointInfo[] } | ErrorReply;
export type RevertReply = { ok: true } | ErrorReply;
export interface ErrorReply {
  ok: false;
  /** `busy`: the agent is running; `not-revertible`: no snapshot was stored. */
  code: 'not-found' | 'conflict' | 'not-revertible' | 'busy' | 'invalid-argument' | 'io';
  message: string;
}
