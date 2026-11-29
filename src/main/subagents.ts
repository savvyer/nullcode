/**
 * Main-process side of subagents (protocol in src/shared/subagents.ts): the card's list, stop and
 * write calls go to the subagents extension of the session's running process; a subagent's
 * transcript is read from its session file, which lives under `<agent dir>/subagents/`.
 *
 * A session without a running process has no running subagents: listing returns nothing and
 * stop/send fail with `not-found` instead of starting pi.
 */
import path from 'node:path';
import { AppFailure, type AppErrorCode } from '../shared/errors.ts';
import { encodeArg, parseExtensionReply } from '../shared/extension-rpc.ts';
import type { SessionEntry } from '../shared/pi-types.ts';
import { LIST_COMMAND, SEND_COMMAND, STOP_COMMAND, type ActionReply, type ListReply, type SubagentErrorReply, type SubagentSnapshot } from '../shared/subagents.ts';
import { isPathInside } from './fs-util.ts';
import type { PiProcess } from './pi/host.ts';
import { readLines, record } from './sessions/parse.ts';
import { unwrap } from './sessions/service.ts';

const REPLY_CODES: Record<SubagentErrorReply['code'], AppErrorCode> = {
  'not-found': 'not-found',
  stopped: 'conflict',
  'invalid-argument': 'invalid-argument',
  limit: 'busy',
};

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

  async #call<T extends { ok: true }>(proc: PiProcess, command: string, args: string[] = []): Promise<T> {
    return parseExtensionReply<T, SubagentErrorReply['code']>(unwrap(await proc.callExtension(`/${command}`, args)), REPLY_CODES, 'subagent');
  }

  /** Runs a command on one subagent of a running session (ids are checked by the bridge and the extension). */
  async #action(sessionId: string, command: string, arg: string): Promise<SubagentSnapshot> {
    const proc = this.#processOf(sessionId);
    if (!proc) throw new AppFailure('not-found', 'the session is not running, so neither are its subagents');
    return (await this.#call<Extract<ActionReply, { ok: true }>>(proc, command, [arg])).snapshot;
  }

  /**
   * Every subagent of the session's process, all depths.
   * @param sessionId Session id.
   */
  async list(sessionId: string): Promise<SubagentSnapshot[]> {
    const proc = this.#processOf(sessionId);
    return proc ? (await this.#call<Extract<ListReply, { ok: true }>>(proc, LIST_COMMAND)).subagents : [];
  }

  /**
   * Stops a subagent; it cannot be continued afterwards.
   * @param sessionId Session id.
   * @param id Subagent id.
   */
  stop(sessionId: string, id: string): Promise<SubagentSnapshot> {
    return this.#action(sessionId, STOP_COMMAND, id);
  }

  /**
   * Writes to a subagent from its card: into its running turn, or as a new run of a finished one.
   * @param sessionId Session id.
   * @param id Subagent id.
   * @param message The user's text.
   */
  send(sessionId: string, id: string, message: string): Promise<SubagentSnapshot> {
    return this.#action(sessionId, SEND_COMMAND, encodeArg({ id, message }));
  }

  /**
   * Entries of a subagent's session file from byte `from` on, in file order (a subagent session
   * never branches); a line pi is still writing is left for the next call.
   * @param file Absolute path from a snapshot or from the tool result that started it.
   * @param from Byte offset `next` of the previous call, 0 for the whole file.
   * @returns The entries and the offset to continue from.
   */
  async entries(file: string, from: number): Promise<{ entries: SessionEntry[]; next: number }> {
    const resolved = path.resolve(file);
    if (!resolved.endsWith('.jsonl') || !isPathInside(this.#root, resolved)) throw new AppFailure('invalid-argument', 'not a subagent session file');
    const entries: SessionEntry[] = [];
    let next: number;
    try {
      ({ offset: next } = await readLines(resolved, from, (line) => {
        const r = record(line);
        if (r && typeof r['type'] === 'string' && r['type'] !== 'session' && typeof r['id'] === 'string') entries.push(r as unknown as SessionEntry);
      }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AppFailure('not-found', 'the subagent has no session file yet');
      throw error;
    }
    return { entries, next };
  }
}
