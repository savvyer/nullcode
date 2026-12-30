/** The client does not own the process: the host feeds it stdout lines and calls `close` on exit. */
import type { Writable } from 'node:stream';
import { errorMessage, fail, ok, type AppError, type Result } from '../../shared/errors.ts';
import {
  PI_EVENT_TYPES,
  type ExtensionUiRequest,
  type ImageContent,
  type PiEvent,
  type PiModel,
  type PiQueue,
  type PiSessionStats,
  type PiSlashCommand,
  type PiState,
  type QueueMode,
  type SessionEntry,
  type ThinkingLevel,
} from '../../shared/pi-types.ts';

/** Only the pi commands nullcode sends. */
export interface PiCommandMap {
  get_state: { req: Record<string, never>; res: PiState };
  prompt: { req: { message: string; images?: ImageContent[]; streamingBehavior?: QueueMode }; res: { disposition: 'started' | 'queued' | 'handled' } };
  /** Only queues, also in an idle pi and during a compaction, where `prompt` starts a run or is refused. */
  steer: { req: { message: string; images?: ImageContent[] }; res: { disposition: 'queued' | 'handled' } };
  follow_up: { req: { message: string; images?: ImageContent[] }; res: unknown };
  clear_queue: { req: Record<string, never>; res: PiQueue };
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

/** pi reports a failure only as message text, so its kind is recognized by the text's start. */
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

export type EventListener = (event: PiEvent) => void;

/** Correlates requests with responses by id; everything else is an event (unknown types wrapped as `unknown`). */
export class RpcClient {
  #stdin: Writable;
  #nextId = 1;
  #pending = new Map<string, Pending>();
  #listeners = new Set<EventListener>();
  #closed: AppError | null = null;
  #onDrained: () => void = () => {};
  /** pi accepted a prompt, but its `agent_start` comes only after that answer. */
  #turnDue = false;
  readonly #idPrefix: string;

  /** @param idPrefix Prefix of request ids (distinguishes hosts in logs). */
  constructor(stdin: Writable, idPrefix = 'nc') {
    this.#stdin = stdin;
    this.#idPrefix = idPrefix;
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  get pending(): number {
    return this.#pending.size;
  }

  /** A request waits for its answer, or an accepted prompt for its turn. */
  get busy(): boolean {
    return this.#pending.size > 0 || this.#turnDue;
  }

  /** @param listener Called once no request waits and none follows at once. */
  onDrained(listener: () => void): void {
    this.#onDrained = listener;
  }

  /** @param listener Called for each event, in stdout order. */
  onEvent(listener: EventListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /**
   * @param timeoutMs Defaults per command (`DEFAULT_TIMEOUTS_MS`).
   * @returns The response data, or a typed failure (`timeout`, `pi-exited`, mapped pi errors).
   */
  request<K extends PiCommand>(type: K, fields: PiCommandMap[K]['req'], timeoutMs?: number): Promise<Result<PiCommandMap[K]['res']>> {
    if (this.#closed) return Promise.resolve(fail(this.#closed.code, this.#closed.message));
    const id = `${this.#idPrefix}${this.#nextId++}`;
    const limit = timeoutMs ?? DEFAULT_TIMEOUTS_MS[type] ?? DEFAULT_TIMEOUTS_MS.default;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#forget(id);
        resolve(fail('timeout', `${type} got no response in ${limit} ms`));
      }, limit);
      this.#pending.set(id, { command: type, resolve: resolve as (r: Result<unknown>) => void, timer });
      this.#write({ ...fields, id, type });
    });
  }

  /** Sends a record that pi does not answer (`extension_ui_response`). */
  send(record: Record<string, unknown>): void {
    if (!this.#closed) this.#write(record);
  }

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
      this.#forget(typed.id);
      clearTimeout(pending.timer);
      if (pending.command === 'prompt' && typed.success === true && (typed.data as { disposition?: unknown } | undefined)?.disposition === 'started') this.#turnDue = true;
      pending.resolve(typed.success === true ? ok(typed.data) : { ok: false, error: mapPiError(pending.command, typeof typed.error === 'string' ? typed.error : 'unknown error') });
      return;
    }
    const event: PiEvent = KNOWN_EVENTS.has(typed.type) ? (typed as PiEvent) : { type: 'unknown', record: typed };
    if (event.type === 'agent_start' || event.type === 'agent_settled') this.#turnDue = false;
    for (const listener of this.#listeners) listener(event);
  }

  close(reason: AppError): void {
    if (this.#closed) return;
    this.#closed = reason;
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.resolve(fail(reason.code, `${pending.command}: ${reason.message}`));
      this.#pending.delete(id);
    }
  }

  #forget(id: string): void {
    this.#pending.delete(id);
    // Later, so that a caller can send its next request first.
    if (this.#pending.size === 0) setImmediate(() => { if (!this.busy && !this.closed) this.#onDrained(); });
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

export function isUiRequest(event: PiEvent): event is ExtensionUiRequest {
  return event.type === 'extension_ui_request' && typeof event.id === 'string';
}
