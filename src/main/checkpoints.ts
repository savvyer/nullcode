/**
 * Only the checkpoints extension writes project files (protocol in src/shared/checkpoints.ts); the
 * main process only reads blobs. The last listing per session is kept, so reading old content
 * needs no extension call.
 */
import { readFile, stat } from 'node:fs/promises';
import type { CheckpointContent, RevertResult } from '../shared/api.ts';
import { blobPath } from './session-paths.ts';
import { LIST_COMMAND, REVERT_COMMAND, type CheckpointInfo, type ErrorReply, type ListReply, type RevertReply } from '../shared/checkpoints.ts';
import { AppFailure, type AppErrorCode } from '../shared/errors.ts';
import { encodeArg, parseExtensionReply } from '../shared/extension-rpc.ts';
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

const parseReply = <T extends { ok: true }>(text: string): T => parseExtensionReply<T, ErrorReply['code']>(text, REPLY_CODES, 'checkpoint');

export class CheckpointService {
  readonly #rootOf: (sessionId: string) => string;
  readonly #processOf: (sessionId: string) => Promise<PiProcess>;
  #listings = new Map<string, CheckpointInfo[]>();

  /** @param rootOf The sessions folder of a session. */
  constructor(rootOf: (sessionId: string) => string, processOf: (sessionId: string) => Promise<PiProcess>) {
    this.#rootOf = rootOf;
    this.#processOf = processOf;
  }

  /** Active branch only, oldest first. */
  async list(sessionId: string): Promise<CheckpointInfo[]> {
    const proc = await this.#processOf(sessionId);
    const { checkpoints } = parseReply<Extract<ListReply, { ok: true }>>(unwrap(await proc.callExtension(`/${LIST_COMMAND}`)));
    this.#listings.delete(sessionId);
    this.#listings.set(sessionId, checkpoints);
    while (this.#listings.size > LISTINGS_KEPT) this.#listings.delete(this.#listings.keys().next().value!);
    return checkpoints;
  }

  /** @param force Overwrite a file that changed since the checkpoint. */
  async revert(sessionId: string, file: string, force: boolean): Promise<RevertResult> {
    const proc = await this.#processOf(sessionId);
    requireIdle(proc, 'reverting');
    this.#listings.delete(sessionId);
    const reply = parseReply<Extract<RevertReply, { ok: true }>>(unwrap(await proc.callExtension(`/${REVERT_COMMAND}`, [encodeArg({ path: file, force })])));
    return { checkpoint: reply.checkpoint, restored: reply.restored };
  }

  async content(sessionId: string, checkpointId: string): Promise<CheckpointContent> {
    const find = (list: CheckpointInfo[] | undefined) => list?.find((c) => c.id === checkpointId);
    const checkpoint = find(this.#listings.get(sessionId)) ?? find(await this.list(sessionId));
    if (!checkpoint) throw new AppFailure('not-found', `checkpoint ${checkpointId} not found`);
    if (!checkpoint.existed) return { text: null, binary: false, size: 0, existed: false };
    const blob = blobPath(this.#rootOf(sessionId), checkpoint);
    if (!blob) return { text: null, binary: checkpoint.binary, size: checkpoint.size, existed: true };
    const info = await stat(blob).catch(() => null);
    if (!info) throw new AppFailure('not-found', 'the snapshot file is missing');
    if (checkpoint.binary || info.size > MAX_CONTENT_BYTES) return { text: null, binary: checkpoint.binary, size: info.size, existed: true };
    return { text: await readFile(blob, 'utf8'), binary: false, size: info.size, existed: true };
  }
}
