/**
 * Main-process side of subagents (protocol in src/shared/subagents.ts): the card's list, stop and
 * write calls go to the subagents extension of the session's running process; a subagent's
 * transcript is read from its session file, which lives under `<agent dir>/subagents/`.
 *
 * A session without a running process has no running subagents: listing returns nothing and stop
 * fails with `not-found`. Writing to a subagent starts the session's pi, which continues the
 * subagent from its file.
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
  readonly #ensure: (sessionId: string) => Promise<PiProcess>;

  /**
   * @param root `<agent dir>/subagents`.
   * @param processOf The session's running process, if any (never starts one).
   * @param ensure The session's process, started if needed.
   */
  constructor(root: string, processOf: (sessionId: string) => PiProcess | undefined, ensure: (sessionId: string) => Promise<PiProcess>) {
    this.#root = root;
    this.#processOf = processOf;
    this.#ensure = ensure;
  }

  /** Whether a path is a subagent session file (inside the subagents folder). */
  #isSubagentFile(file: string): boolean {
    const resolved = path.resolve(file);
    return resolved.endsWith('.jsonl') && isPathInside(this.#root, resolved);
  }

  async #call<T extends { ok: true }>(proc: PiProcess, command: string, args: string[] = []): Promise<T> {
    return parseExtensionReply<T, SubagentErrorReply['code']>(unwrap(await proc.callExtension(`/${command}`, args)), REPLY_CODES, 'subagent');
  }

  /** Runs a command on one subagent (ids are checked by the bridge and the extension). */
  async #action(proc: PiProcess, command: string, arg: string): Promise<SubagentSnapshot> {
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
    const proc = this.#processOf(sessionId);
    if (!proc) throw new AppFailure('not-found', 'the session is not running, so neither are its subagents');
    return this.#action(proc, STOP_COMMAND, id);
  }

  /**
   * Writes to a subagent from its card: into its running turn, or as a new run of a finished or
   * stopped one, continued from its file when the session's pi has started since.
   * @param sessionId Session id.
   * @param id Subagent id.
   * @param message The user's text.
   * @param file Its session file, when the card knows it.
   */
  async send(sessionId: string, id: string, message: string, file?: string): Promise<SubagentSnapshot> {
    if (file !== undefined && !this.#isSubagentFile(file)) throw new AppFailure('invalid-argument', 'not a subagent session file');
    const proc = await this.#ensure(sessionId);
    return this.#action(proc, SEND_COMMAND, encodeArg(file ? { id, message, file } : { id, message }));
  }

  /**
   * Entries of a subagent's session file from byte `from` on, in file order (a subagent session
   * never branches); a line pi is still writing is left for the next call.
   * @param file Absolute path from a snapshot or from the tool result that started it.
   * @param from Byte offset `next` of the previous call, 0 for the whole file.
   * @returns The entries and the offset to continue from.
   */
  async entries(file: string, from: number): Promise<{ entries: SessionEntry[]; next: number }> {
    if (!this.#isSubagentFile(file)) throw new AppFailure('invalid-argument', 'not a subagent session file');
    const resolved = path.resolve(file);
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
