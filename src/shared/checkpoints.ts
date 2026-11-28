/**
 * Protocol between the checkpoints pi extension (pi-extensions/checkpoints.ts) and the main process.
 *
 * - The extension snapshots a file before `write`/`edit` and, after the tool ran, appends one
 *   `nc-checkpoint` custom entry per changed file (`CheckpointRecord`). Old content lives in a blob
 *   store: `<NULLCODE_CHECKPOINT_DIR>/<store session id>/<sha256>`; entries keep the store id, so
 *   forks and clones (which copy entries) still find the blobs of their parent.
 * - The main process calls the extension's commands through src/shared/extension-rpc.ts:
 *   `/nc-checkpoints <nonce>` lists, `/nc-revert <nonce> <base64url JSON RevertRequest>` reverts.
 */

/** Custom entry type of a recorded change. */
export const CHECKPOINT_ENTRY = 'nc-checkpoint';
/** Custom entry type recording that a checkpoint was reverted. */
export const REVERT_ENTRY = 'nc-revert';
/** Command that lists checkpoints of the active branch. */
export const LIST_COMMAND = 'nc-checkpoints';
/** Command that reverts the last change of one file. */
export const REVERT_COMMAND = 'nc-revert';
/** Environment variable naming the blob store root (`<userData>/checkpoints`). */
export const CHECKPOINT_DIR_ENV = 'NULLCODE_CHECKPOINT_DIR';
/** Files larger than this are recorded without content and cannot be reverted. */
export const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024;
/** A blob name: the sha256 hex of its content. */
export const SHA256_HEX = /^[0-9a-f]{64}$/;
/** A blob store directory name (a session id; never `.`, `..` or a path). */
export const STORE_ID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/;

/**
 * Where a record's old content lives in the blob store, after checking both names, since records
 * come from session files.
 * @param record `store` and `before` of a checkpoint.
 * @returns `[storeDir, blobName]` relative to the store root, or null when there is no valid blob reference.
 */
export function blobRef(record: Pick<CheckpointRecord, 'store' | 'before'>): [string, string] | null {
  return record.before && SHA256_HEX.test(record.before) && STORE_ID.test(record.store) ? [record.store, record.before] : null;
}

/** Data of one `nc-checkpoint` entry. */
export interface CheckpointRecord {
  v: 1;
  /** Unique id: the tool call id, plus `#<n>` when one call changed several files. */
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
  /** Session id whose blob dir holds `before`. */
  store: string;
  /** Why no snapshot was stored; such checkpoints cannot be reverted. */
  skipped?: 'too-large' | 'not-a-file' | 'unreadable';
  /** ISO time of the change. */
  timestamp: string;
}

/** Data of one `nc-revert` entry. */
export interface RevertRecord {
  v: 1;
  checkpointId: string;
  path: string;
  timestamp: string;
}

/** A checkpoint as listed to the main process and the UI. */
export interface CheckpointInfo extends CheckpointRecord {
  /** Path relative to the session cwd with `/` separators, or the absolute path when outside it. */
  relPath: string;
  reverted: boolean;
  /** True for the newest unreverted checkpoint of its path (the one `revert` would undo). */
  latest: boolean;
}

/** Argument of the revert command. */
export interface RevertRequest {
  /** Absolute path of the file (as in `CheckpointInfo.path`). */
  path: string;
  /** Overwrite even if the file changed since the checkpoint. */
  force?: boolean;
}

/** Reply of the list command. */
export type ListReply = { ok: true; checkpoints: CheckpointInfo[] } | ErrorReply;
/** Reply of the revert command. */
export type RevertReply = { ok: true; checkpoint: CheckpointInfo; restored: 'written' | 'deleted' } | ErrorReply;
/** Failure reply of either command. */
export interface ErrorReply {
  ok: false;
  /** `busy`: the agent is running; `not-revertible`: no snapshot was stored. */
  code: 'not-found' | 'conflict' | 'not-revertible' | 'busy' | 'invalid-argument' | 'io';
  message: string;
}

/**
 * Encodes a JSON value as base64url without padding (safe as one command argument).
 * @param value Any JSON-serializable value.
 * @returns The encoded text.
 */
export function encodeArg(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decodes `encodeArg` output.
 * @param text base64url text.
 * @returns The parsed value; throws on malformed input.
 */
export function decodeArg(text: string): unknown {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}
