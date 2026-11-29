/**
 * Main-process side of subagents (protocol in src/shared/subagents.ts): the card's list, stop and
 * write calls go to the subagents extension of the session's running process; a subagent's
 * transcript is read from its session file, which lives under `<agent dir>/subagents/`.
 *
 * A session without a running process has no running subagents: listing returns nothing and
 * stop/send fail with `not-found` instead of starting pi.
 */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { encodeArg } from '../shared/checkpoints.ts';
import { AppFailure, type AppErrorCode } from '../shared/errors.ts';
import type { SessionEntry } from '../shared/pi-types.ts';
import { LIST_COMMAND, SEND_COMMAND, STOP_COMMAND, SUBAGENT_ID, type ActionReply, type ListReply, type SubagentErrorReply, type SubagentSnapshot } from '../shared/subagents.ts';
import { isPathInside, isRecord } from './fs-util.ts';
import type { PiProcess } from './pi/host.ts';
import { unwrap } from './sessions/service.ts';

/** Transcripts above this size are not read. */
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

const REPLY_CODES: Record<SubagentErrorReply['code'], AppErrorCode> = {
  'not-found': 'not-found',
  stopped: 'conflict',
  'invalid-argument': 'invalid-argument',
  limit: 'busy',
};

function parseReply<T extends { ok: boolean }>(text: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppFailure('pi-error', 'malformed subagent reply');
  }
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') throw new AppFailure('pi-error', 'malformed subagent reply');
  const reply = value as T & { code?: string; message?: string };
  if (!reply.ok) throw new AppFailure(REPLY_CODES[reply.code as SubagentErrorReply['code']] ?? 'pi-error', reply.message ?? 'subagent command failed', { reason: reply.code ?? null });
  return reply;
}

/** Subagent operations on a session process. */
export class SubagentService {
  readonly #root: string;
  readonly #processOf: (sessionId: string) => PiProcess | undefined;

  /**
   * @param root `<agent dir>/subagents`.
   * @param processOf The session's running process, if any (never starts one).
   */
  constructor(root: string, processOf: (sessionId: string) => PiProcess | undefined) {
    this.#root = root;
    this.#processOf = processOf;
  }

  #running(sessionId: string): PiProcess {
    const proc = this.#processOf(sessionId);
    if (!proc) throw new AppFailure('not-found', 'the session is not running, so neither are its subagents');
    return proc;
  }

  /**
   * Every subagent of the session's process, all depths.
   * @param sessionId Session id.
   */
  async list(sessionId: string): Promise<SubagentSnapshot[]> {
    const proc = this.#processOf(sessionId);
    if (!proc) return [];
    return parseReply<Extract<ListReply, { ok: true }>>(unwrap(await proc.callExtension(`/${LIST_COMMAND}`))).subagents;
  }

  /**
   * Stops a subagent; it cannot be continued afterwards.
   * @param sessionId Session id.
   * @param id Subagent id.
   */
  async stop(sessionId: string, id: string): Promise<SubagentSnapshot> {
    if (!SUBAGENT_ID.test(id)) throw new AppFailure('invalid-argument', 'bad subagent id');
    const proc = this.#running(sessionId);
    return parseReply<Extract<ActionReply, { ok: true }>>(unwrap(await proc.callExtension(`/${STOP_COMMAND}`, [id]))).snapshot;
  }

  /**
   * Writes to a subagent from its card: into its running turn, or as a new run of a finished one.
   * @param sessionId Session id.
   * @param id Subagent id.
   * @param message The user's text.
   */
  async send(sessionId: string, id: string, message: string): Promise<SubagentSnapshot> {
    if (!SUBAGENT_ID.test(id)) throw new AppFailure('invalid-argument', 'bad subagent id');
    const proc = this.#running(sessionId);
    return parseReply<Extract<ActionReply, { ok: true }>>(unwrap(await proc.callExtension(`/${SEND_COMMAND}`, [encodeArg({ id, message })]))).snapshot;
  }

  /**
   * Entries of a subagent's session file, in file order (a subagent session never branches).
   * @param file Absolute path from a snapshot or from the tool result that started it.
   */
  async entries(file: string): Promise<SessionEntry[]> {
    const resolved = path.resolve(file);
    if (!resolved.endsWith('.jsonl') || !isPathInside(this.#root, resolved)) throw new AppFailure('invalid-argument', 'not a subagent session file');
    let size: number;
    try {
      size = (await stat(resolved)).size;
    } catch {
      throw new AppFailure('not-found', 'the subagent has no session file yet');
    }
    if (size > MAX_TRANSCRIPT_BYTES) throw new AppFailure('too-large', 'the subagent transcript is too large to show');
    const entries: SessionEntry[] = [];
    for (const line of (await readFile(resolved, 'utf8')).split('\n')) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        // A line pi is still writing.
        continue;
      }
      if (isRecord(value) && typeof value['type'] === 'string' && value['type'] !== 'session' && typeof value['id'] === 'string') entries.push(value as unknown as SessionEntry);
    }
    return entries;
  }
}
