/**
 * Main-process side of subagents (protocol in src/shared/subagents.ts).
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
import { isSubagentFile } from './fs-util.ts';
import type { PiProcess } from './pi/host.ts';
import { readLines, record } from './sessions/parse.ts';
import { unwrap } from './sessions/service.ts';

const REPLY_CODES: Record<SubagentErrorReply['code'], AppErrorCode> = {
  'not-found': 'not-found',
  failed: 'pi-error',
  'invalid-argument': 'invalid-argument',
  limit: 'busy',
};

export class SubagentService {
  readonly #roots: () => string[];
  readonly #processOf: (sessionId: string) => PiProcess | undefined;
  readonly #ensure: (sessionId: string) => Promise<PiProcess>;

  /**
   * @param roots The sessions folders; subagent files are `<root>/<session id>/subagents/*.jsonl`.
   * @param processOf The session's running process, if any (never starts one).
   */
  constructor(roots: () => string[], processOf: (sessionId: string) => PiProcess | undefined, ensure: (sessionId: string) => Promise<PiProcess>) {
    this.#roots = roots;
    this.#processOf = processOf;
    this.#ensure = ensure;
  }

  /** The resolved path of a subagent session file; throws for any other path. */
  #subagentFile(file: string): string {
    if (!this.#roots().some((root) => isSubagentFile(root, file))) throw new AppFailure('invalid-argument', 'not a subagent session file');
    return path.resolve(file);
  }

  async #call<T extends { ok: true }>(proc: PiProcess, command: string, args: string[] = []): Promise<T> {
    return parseExtensionReply<T, SubagentErrorReply['code']>(unwrap(await proc.callExtension(`/${command}`, args)), REPLY_CODES, 'subagent');
  }

  /** Runs a command on one subagent (ids are checked by the bridge and the extension). */
  async #action(proc: PiProcess, command: string, arg: string): Promise<SubagentSnapshot> {
    return proc.hostSnapshot((await this.#call<Extract<ActionReply, { ok: true }>>(proc, command, [arg])).snapshot);
  }

  /** All depths. */
  async list(sessionId: string): Promise<SubagentSnapshot[]> {
    const proc = this.#processOf(sessionId);
    return proc ? (await this.#call<Extract<ListReply, { ok: true }>>(proc, LIST_COMMAND)).subagents.map((s) => proc.hostSnapshot(s)) : [];
  }

  /** Stops a subagent's current run; it can be continued with `send`. */
  stop(sessionId: string, id: string): Promise<SubagentSnapshot> {
    const proc = this.#processOf(sessionId);
    if (!proc) throw new AppFailure('not-found', 'the session is not running, so neither are its subagents');
    return this.#action(proc, STOP_COMMAND, id);
  }

  /**
   * Writes to a subagent from its card: into its running turn, or as a new run of a finished or
   * stopped one, which the extension finds by its id and continues from its file (after the
   * session's pi has started again too).
   */
  async send(sessionId: string, id: string, message: string): Promise<SubagentSnapshot> {
    const proc = await this.#ensure(sessionId);
    return this.#action(proc, SEND_COMMAND, encodeArg({ id, message }));
  }

  /**
   * Entries of a subagent's session file from byte `from` on, in file order (a subagent session
   * never branches); a line pi is still writing is left for the next call.
   * @param from Byte offset `next` of the previous call, 0 for the whole file.
   */
  async entries(file: string, from: number): Promise<{ entries: SessionEntry[]; next: number }> {
    const resolved = this.#subagentFile(file);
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
