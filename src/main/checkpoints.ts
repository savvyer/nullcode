/**
 * Main-process side of file checkpoints: lists and reverts through the checkpoints extension's
 * commands (protocol in src/shared/checkpoints.ts) and reads old content from the blob store for
 * the changes panel. Only the extension writes project files; the main process only reads blobs.
 * The last listing per session is kept, so reading old content needs no extension call.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CheckpointContent, RevertResult } from '../shared/api.ts';
import { blobRef, encodeArg, LIST_COMMAND, REVERT_COMMAND, type CheckpointInfo, type ErrorReply, type ListReply, type RevertReply } from '../shared/checkpoints.ts';
import { AppFailure, type AppErrorCode } from '../shared/errors.ts';
import { isRecord } from './fs-util.ts';
import type { PiProcess } from './pi/host.ts';
import { requireIdle, unwrap } from './sessions/service.ts';

/** Old content above this size is not sent to the renderer. */
const MAX_CONTENT_BYTES = 2 * 1024 * 1024;
/** Sessions whose last listing is kept. */
const LISTINGS_KEPT = 32;

const REPLY_CODES: Record<ErrorReply['code'], AppErrorCode> = {
  'not-found': 'not-found',
  conflict: 'conflict',
  'not-revertible': 'not-found',
  busy: 'busy',
  'invalid-argument': 'invalid-argument',
  io: 'internal',
};

function parseReply<T extends { ok: boolean }>(text: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppFailure('pi-error', 'malformed checkpoint reply');
  }
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') throw new AppFailure('pi-error', 'malformed checkpoint reply');
  const reply = value as T & { code?: string; message?: string };
  if (!reply.ok) throw new AppFailure(REPLY_CODES[reply.code as ErrorReply['code']] ?? 'pi-error', reply.message ?? 'checkpoint command failed', { reason: reply.code ?? null });
  return reply;
}

/** Checkpoint operations on a session process. */
export class CheckpointService {
  readonly #root: string;
  readonly #processOf: (sessionId: string) => Promise<PiProcess>;
  #listings = new Map<string, CheckpointInfo[]>();

  /**
   * @param root Blob store root (`<userData>/checkpoints`).
   * @param processOf Returns the session's running process (starting it if needed).
   */
  constructor(root: string, processOf: (sessionId: string) => Promise<PiProcess>) {
    this.#root = root;
    this.#processOf = processOf;
  }

  /**
   * Checkpoints of the session's active branch, oldest first.
   * @param sessionId Session id.
   */
  async list(sessionId: string): Promise<CheckpointInfo[]> {
    const proc = await this.#processOf(sessionId);
    const { checkpoints } = parseReply<Extract<ListReply, { ok: true }>>(unwrap(await proc.callExtension(`/${LIST_COMMAND}`)));
    this.#listings.delete(sessionId);
    this.#listings.set(sessionId, checkpoints);
    while (this.#listings.size > LISTINGS_KEPT) this.#listings.delete(this.#listings.keys().next().value!);
    return checkpoints;
  }

  /**
   * Reverts the last change of a file.
   * @param sessionId Session id.
   * @param file Absolute path as listed.
   * @param force Overwrite a file that changed since the checkpoint.
   */
  async revert(sessionId: string, file: string, force: boolean): Promise<RevertResult> {
    const proc = await this.#processOf(sessionId);
    requireIdle(proc, 'reverting');
    this.#listings.delete(sessionId);
    const reply = parseReply<Extract<RevertReply, { ok: true }>>(unwrap(await proc.callExtension(`/${REVERT_COMMAND}`, [encodeArg({ path: file, force })])));
    return { checkpoint: reply.checkpoint, restored: reply.restored };
  }

  /**
   * Old content of a checkpoint for diffs.
   * @param sessionId Session id.
   * @param checkpointId Checkpoint id from `list` (looked up in the last listing, else listed again).
   */
  async content(sessionId: string, checkpointId: string): Promise<CheckpointContent> {
    const find = (list: CheckpointInfo[] | undefined) => list?.find((c) => c.id === checkpointId);
    const checkpoint = find(this.#listings.get(sessionId)) ?? find(await this.list(sessionId));
    if (!checkpoint) throw new AppFailure('not-found', `checkpoint ${checkpointId} not found`);
    if (!checkpoint.existed) return { text: null, binary: false, size: 0, existed: false };
    const ref = blobRef(checkpoint);
    if (!ref) return { text: null, binary: checkpoint.binary, size: checkpoint.size, existed: true };
    const blob = path.join(this.#root, ...ref);
    const info = await stat(blob).catch(() => null);
    if (!info) throw new AppFailure('not-found', 'the snapshot file is missing');
    if (checkpoint.binary || info.size > MAX_CONTENT_BYTES) return { text: null, binary: checkpoint.binary, size: info.size, existed: true };
    return { text: await readFile(blob, 'utf8'), binary: false, size: info.size, existed: true };
  }
}
