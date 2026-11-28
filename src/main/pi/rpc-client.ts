/**
 * Typed request/response client for one `pi --mode rpc` process (src/main/pi/pi-rpc.md §2-§3).
 * The client does not own the process: the host feeds it stdout lines and calls `close` on exit.
 */
import type { Writable } from 'node:stream';
import { errorMessage, fail, ok, type AppError, type Result } from '../../shared/errors.ts';
import {
  PI_EVENT_TYPES,
  type ExtensionUiRequest,
  type ImageContent,
  type PiEvent,
  type PiModel,
  type PiSessionStats,
  type PiSlashCommand,
  type PiState,
  type SessionEntry,
  type ThinkingLevel,
} from '../../shared/pi-types.ts';

/** Request fields and response data of the pi commands nullcode sends (src/main/pi/pi-rpc.md §3 lists the rest). */
export interface PiCommandMap {
  get_state: { req: Record<string, never>; res: PiState };
  prompt: { req: { message: string; images?: ImageContent[]; streamingBehavior?: 'steer' | 'followUp' }; res: { disposition: 'started' | 'queued' | 'handled' } };
  abort: { req: Record<string, never>; res: undefined };
  compact: { req: { customInstructions?: string }; res: unknown };
  set_model: { req: { provider: string; modelId: string }; res: PiModel };
  set_thinking_level: { req: { level: ThinkingLevel }; res: undefined };
  get_session_stats: { req: Record<string, never>; res: PiSessionStats };
  get_commands: { req: Record<string, never>; res: { commands: PiSlashCommand[] } };
  get_entries: { req: { since?: string }; res: { entries: SessionEntry[]; leafId: string | null } };
  fork: { req: { entryId: string }; res: { text: string; cancelled: boolean } };
  clone: { req: Record<string, never>; res: { cancelled: boolean } };
  set_session_name: { req: { name: string }; res: undefined };
}
/** A command name. */
export type PiCommand = keyof PiCommandMap;

/** Default response timeouts; `compact` and `abort` wait for model work, `prompt` for preflight and extension commands. */
export const DEFAULT_TIMEOUTS_MS: Partial<Record<PiCommand, number>> & { default: number } = {
  default: 15_000,
  prompt: 120_000,
  compact: 15 * 60_000,
  abort: 120_000,
  fork: 60_000,
  clone: 60_000,
};

const KNOWN_EVENTS: ReadonlySet<string> = new Set(PI_EVENT_TYPES);

/**
 * Maps a pi error message to a typed failure (src/main/pi/pi-rpc.md §7).
 * @param command The command that failed.
 * @param message pi's `error` text.
 * @returns The `AppError` the UI switches on.
 */
export function mapPiError(command: string, message: string): AppError {
  const noKey = /^No API key found for (\S+?)\.?(?:\s|$)/.exec(message);
  if (noKey) return { code: 'no-api-key', message: `No API key for ${noKey[1]}`, detail: { provider: noKey[1] ?? null } };
  if (message.startsWith('Model not found:')) return { code: 'model-not-found', message };
  if (message.startsWith('Agent is already processing')) return { code: 'busy', message };
  if (message.startsWith('Cannot submit a prompt while compaction')) return { code: 'busy', message };
  return { code: 'pi-error', message: `${command}: ${message}` };
}

interface Pending {
  command: string;
  resolve: (result: Result<unknown>) => void;
  timer: NodeJS.Timeout;
}

/** Receives every non-response record. */
export type EventListener = (event: PiEvent) => void;

/** Correlates requests with responses by id; everything else is an event (unknown types wrapped as `unknown`). */
export class RpcClient {
  #stdin: Writable;
  #nextId = 1;
  #pending = new Map<string, Pending>();
  #listeners = new Set<EventListener>();
  #closed: AppError | null = null;
  readonly #idPrefix: string;

  /**
   * @param stdin pi's stdin.
   * @param idPrefix Prefix of request ids (distinguishes hosts in logs).
   */
  constructor(stdin: Writable, idPrefix = 'nc') {
    this.#stdin = stdin;
    this.#idPrefix = idPrefix;
  }

  /** Whether `close` was called. */
  get closed(): boolean {
    return this.#closed !== null;
  }

  /** Requests still waiting for their response. */
  get pending(): number {
    return this.#pending.size;
  }

  /**
   * Subscribes to events.
   * @param listener Called for each event, in stdout order.
   * @returns Unsubscribe function.
   */
  onEvent(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * Sends one command and waits for its response.
   * @param type Command name.
   * @param fields Request fields.
   * @param timeoutMs Response timeout; defaults per command (`DEFAULT_TIMEOUTS_MS`).
   * @returns The response data, or a typed failure (`timeout`, `pi-exited`, mapped pi errors).
   */
  request<K extends PiCommand>(type: K, fields: PiCommandMap[K]['req'], timeoutMs?: number): Promise<Result<PiCommandMap[K]['res']>> {
    if (this.#closed) return Promise.resolve(fail(this.#closed.code, this.#closed.message));
    const id = `${this.#idPrefix}${this.#nextId++}`;
    const limit = timeoutMs ?? DEFAULT_TIMEOUTS_MS[type] ?? DEFAULT_TIMEOUTS_MS.default;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        resolve(fail('timeout', `${type} got no response in ${limit} ms`));
      }, limit);
      this.#pending.set(id, { command: type, resolve: resolve as (r: Result<unknown>) => void, timer });
      this.#write({ ...fields, id, type });
    });
  }

  /**
   * Sends a record that pi does not answer (`extension_ui_response`).
   * @param record The full record including `type`.
   */
  send(record: Record<string, unknown>): void {
    if (!this.#closed) this.#write(record);
  }

  /**
   * Handles one stdout line.
   * @param line A complete line without LF.
   */
  handleLine(line: string): void {
    if (line.trim() === '') return;
    let record: unknown;
    try {
      record = JSON.parse(line);
    } catch {
      // Not protocol (pi writes protocol only to stdout; a stray print from an extension): ignore.
      return;
    }
    if (typeof record !== 'object' || record === null || typeof (record as { type?: unknown }).type !== 'string') return;
    const typed = record as { type: string; id?: unknown; command?: string; success?: boolean; error?: string; data?: unknown };
    if (typed.type === 'response') {
      if (typeof typed.id !== 'string') return;
      const pending = this.#pending.get(typed.id);
      if (!pending) return;
      this.#pending.delete(typed.id);
      clearTimeout(pending.timer);
      pending.resolve(typed.success === true ? ok(typed.data) : { ok: false, error: mapPiError(pending.command, typeof typed.error === 'string' ? typed.error : 'unknown error') });
      return;
    }
    const event: PiEvent = KNOWN_EVENTS.has(typed.type) ? (typed as PiEvent) : { type: 'unknown', record: typed };
    for (const listener of this.#listeners) listener(event);
  }

  /**
   * Fails every pending request and rejects future ones.
   * @param reason Why (usually `pi-exited`).
   */
  close(reason: AppError): void {
    if (this.#closed) return;
    this.#closed = reason;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.resolve(fail(reason.code, `${pending.command}: ${reason.message}`));
      this.#pending.delete(id);
    }
  }

  #write(record: Record<string, unknown>): void {
    try {
      this.#stdin.write(`${JSON.stringify(record)}\n`);
    } catch (error) {
      // Synchronous write failure (stream destroyed): the exit handler closes the client.
      this.close({ code: 'pi-exited', message: `stdin closed: ${errorMessage(error)}` });
    }
  }
}

/** Narrows an event to an extension UI request. */
export function isUiRequest(event: PiEvent): event is ExtensionUiRequest {
  return event.type === 'extension_ui_request' && typeof event.id === 'string';
}
