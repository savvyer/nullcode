/**
 * pi process host: spawns `rpc-entry.js` children, tracks their lifecycle and state, detects
 * crashes, and stops them on request or app quit. It knows nothing about sessions beyond what pi
 * reports; src/main/sessions/service.ts decides what to run.
 *
 * Lifecycle of a `PiProcess`: `starting` (spawned, waiting for the first `get_state`) → `ready`
 * → `exited`. A process that exits without `stop()` emits `crashed`. Children get their stdin as a
 * pipe, so they also exit when the main process dies without cleanup (pi exits on stdin EOF).
 * Replies of nullcode's extension commands (src/shared/extension-rpc.ts) are taken out of the
 * event stream here and never forwarded.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage, type AppError, type Result } from '../../shared/errors.ts';
import { parseEvent, parseReply } from '../../shared/extension-rpc.ts';
import { isSnapshot, SUBAGENT_CHANNEL, type SubagentStatus } from '../../shared/subagents.ts';
import { isTask, TASKS_CHANNEL } from '../../shared/tasks.ts';
import { BROWSER_CHANNEL, isBrowserRequest, type BrowserRequest } from '../../shared/browser.ts';
import type { PiEvent, PiState } from '../../shared/pi-types.ts';
import { Emitter } from '../../shared/emitter.ts';
import { LineDecoder } from './jsonl.ts';
import { isUiRequest, RpcClient, type PiCommand, type PiCommandMap } from './rpc-client.ts';

/** How to start one child. */
export interface StartOptions {
  /** Node runtime: Electron with ELECTRON_RUN_AS_NODE=1 (`piRuntime`), or node in tests. */
  nodePath: string;
  /** Absolute path of pi's `dist/bundle/rpc-entry.js`. */
  entry: string;
  /** pi arguments (`buildPiArgs`). */
  args: string[];
  env: Record<string, string>;
  cwd: string;
}

/** Events of the host. */
export interface HostEvents {
  /** A pi record other than a response or a nullcode reply. `agent_end.messages` is replaced by `messageCount`. */
  event: { process: PiProcess; event: PiEvent };
  /** `isStreaming` flipped (agent_start / agent_settled) or the process became ready or exited. */
  status: { process: PiProcess };
  /** `process.state` changed (a `get_state` answer, or an effort or name change pi announced). */
  state: { process: PiProcess };
  /** A browser tool call (src/shared/browser.ts); the answer goes back with `callExtension`. */
  browser: { process: PiProcess; request: BrowserRequest };
  /** The process exited without `stop()`. */
  crashed: { process: PiProcess; code: number | null; signal: string | null; stderr: string };
}

/** Timings of stop. */
export interface HostOptions {
  /** After closing stdin, wait this long before SIGTERM (default 3 s), then as long again before SIGKILL. */
  stopGraceMs?: number;
}

const STDERR_TAIL = 16 * 1024;
/** How long a new process may take to answer its first `get_state`. */
const START_TIMEOUT_MS = 30_000;
let nextHandle = 1;

/** One running pi child. */
export class PiProcess {
  /** Stable id of this child (sessions change on fork/clone; the process does not). */
  readonly handle: string;
  readonly options: StartOptions;
  readonly client: RpcClient;
  readonly child: ChildProcessWithoutNullStreams;
  /** True between `agent_start` and `agent_settled`. */
  streaming = false;
  /** Last reported status of each subagent of this process (src/shared/subagents.ts). */
  readonly subagents = new Map<string, SubagentStatus>();
  phase: 'starting' | 'ready' | 'exited' = 'starting';
  /** Set by `stop()`: the exit is expected. */
  stopping = false;
  stderr = '';
  /** Resolves when the child has exited. */
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  #replyWaiters = new Map<string, (text: string) => void>();
  #state: PiState | null = null;
  readonly #onState: (proc: PiProcess) => void;

  /**
   * @param options What was started.
   * @param child The spawned child.
   * @param onState Called after `state` changed.
   */
  constructor(options: StartOptions, child: ChildProcessWithoutNullStreams, onState: (proc: PiProcess) => void) {
    this.handle = `pi${nextHandle++}`;
    this.options = options;
    this.child = child;
    this.#onState = onState;
    this.client = new RpcClient(child.stdin, `${this.handle}-`);
    this.exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  }

  /** Latest `get_state`; refreshed after start, settle and session replacement, patched on effort and name events. */
  get state(): PiState | null {
    return this.#state;
  }

  set state(next: PiState | null) {
    // A replaced session ended the old one's subagents (pi-extensions/subagents.ts).
    if (next?.sessionId !== this.#state?.sessionId) this.subagents.clear();
    this.#state = next;
    this.#onState(this);
  }

  /** Subagents of this process that are working; they outlive the turn that started them. */
  get subagentsRunning(): number {
    let n = 0;
    for (const status of this.subagents.values()) if (status === 'running') n++;
    return n;
  }

  /** A turn runs or a subagent works: the process must not be stopped, restarted or have its session replaced. */
  get busy(): boolean {
    return this.streaming || this.subagentsRunning > 0;
  }

  /** The session pi currently runs (changes after fork, clone, new and switch). */
  get sessionId(): string | null {
    return this.#state?.sessionId ?? null;
  }

  /**
   * Sends a command (see `RpcClient.request`).
   * @returns The typed result.
   */
  request<K extends PiCommand>(type: K, fields: PiCommandMap[K]['req'], timeoutMs?: number): Promise<Result<PiCommandMap[K]['res']>> {
    return this.client.request(type, fields, timeoutMs);
  }

  /**
   * Re-reads `get_state` into `state`.
   * @returns The new state or the failure.
   */
  async refreshState(): Promise<Result<PiState>> {
    const result = await this.client.request('get_state', {});
    if (result.ok) this.state = result.value;
    return result;
  }

  /**
   * Runs a nullcode extension command and returns its notify reply (src/shared/extension-rpc.ts).
   * @param command Command line without the nonce, e.g. `/nc-checkpoints`.
   * @param args Arguments after the nonce.
   * @returns The reply JSON text, or a failure when pi answered without a reply.
   */
  async callExtension(command: string, args: string[] = []): Promise<Result<string>> {
    const nonce = `${this.handle}x${Math.random().toString(36).slice(2, 10)}`;
    let reply: string | null = null;
    this.#replyWaiters.set(nonce, (text) => { reply = text; });
    try {
      const result = await this.request('prompt', { message: [command, nonce, ...args].join(' ') });
      if (!result.ok) return result;
      // pi writes the command's notify line before the `handled` response line, and lines are
      // handled in order, so the reply is already here if the command produced one.
      if (reply === null) return { ok: false, error: { code: 'pi-error', message: `${command} gave no reply (disposition ${result.value.disposition})` } };
      return { ok: true, value: reply };
    } finally {
      this.#replyWaiters.delete(nonce);
    }
  }

  /** @returns true when the notify was a nullcode reply (and must not reach the UI). */
  takeReply(message: string): boolean {
    const reply = parseReply(message);
    if (!reply) return false;
    if (reply.nonce !== null) this.#replyWaiters.get(reply.nonce)?.(reply.text);
    return true;
  }

  /**
   * Answers an extension dialog (`select`, `confirm`, `input`, `editor`).
   * @param response `{ id, value? , confirmed?, cancelled? }`.
   */
  respondUi(response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }): void {
    this.client.send({ type: 'extension_ui_response', ...response });
  }
}

/** Spawns and supervises pi children. */
export class PiHost extends Emitter<HostEvents> {
  #processes = new Set<PiProcess>();
  readonly #stopGraceMs: number;

  constructor(options: HostOptions = {}) {
    super();
    this.#stopGraceMs = options.stopGraceMs ?? 3_000;
  }

  /** Live processes (not yet exited). */
  get processes(): PiProcess[] {
    return [...this.#processes];
  }

  /**
   * Spawns pi and waits until it answers `get_state`.
   * @param options What to run.
   * @returns The ready process, or `pi-start-failed` with pi's stderr when it exits or stalls first.
   */
  async start(options: StartOptions): Promise<Result<PiProcess>> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(options.nodePath, [options.entry, ...options.args], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      return { ok: false, error: { code: 'pi-start-failed', message: `spawn failed: ${errorMessage(error)}` } };
    }
    const proc = new PiProcess(options, child, (p) => this.emit('state', { process: p }));
    this.#processes.add(proc);
    this.#wire(proc);
    const spawnError = new Promise<AppError>((resolve) => child.once('error', (error) => resolve({ code: 'pi-start-failed', message: `spawn failed: ${error.message}` })));
    const exitedEarly = proc.exited.then(async ({ code, signal }): Promise<AppError> => {
      // 'exit' can precede the last stderr chunk; give the pipe a moment to drain.
      await delay(50);
      return { code: 'pi-start-failed', message: `pi exited during startup (${signal ?? code})${proc.stderr ? `: ${proc.stderr.trim().slice(-2000)}` : ''}` };
    });
    const state = proc.refreshState().then((result): AppError | null => (result.ok ? null : result.error));
    const cancelTimeout = new AbortController();
    const timeout = delay(START_TIMEOUT_MS, { code: 'pi-start-failed', message: `pi did not answer get_state in ${START_TIMEOUT_MS} ms` } satisfies AppError, { signal: cancelTimeout.signal, ref: false }).catch(() => null);
    let failure = await Promise.race([state, exitedEarly, spawnError, timeout]);
    cancelTimeout.abort();
    if (failure?.code === 'pi-exited') failure = await exitedEarly;
    if (failure) {
      await this.stop(proc);
      return { ok: false, error: failure };
    }
    proc.phase = 'ready';
    this.emit('status', { process: proc });
    return { ok: true, value: proc };
  }

  /**
   * Stops a child: close stdin (pi shuts down cleanly), then SIGTERM, then SIGKILL.
   * @param proc The process.
   * @returns Resolves after exit.
   */
  async stop(proc: PiProcess): Promise<void> {
    if (proc.phase === 'exited') return;
    proc.stopping = true;
    if (proc.child.pid === undefined) {
      // Spawn failed: there is no process and 'exit' may never fire.
      proc.phase = 'exited';
      this.#processes.delete(proc);
      return;
    }
    proc.child.stdin.end();
    const grace = () => delay(this.#stopGraceMs, 'timeout' as const, { ref: false });
    if ((await Promise.race([proc.exited, grace()])) === 'timeout') {
      proc.child.kill('SIGTERM');
      if ((await Promise.race([proc.exited, grace()])) === 'timeout') proc.child.kill('SIGKILL');
    }
    await proc.exited;
  }

  /** Stops every child (app quit). */
  async stopAll(): Promise<void> {
    await Promise.all(this.processes.map((proc) => this.stop(proc)));
  }

  /** Last-resort synchronous kill for `process.on('exit')`: no waiting is possible there. */
  killAllSync(): void {
    for (const proc of this.#processes) {
      proc.stopping = true;
      try {
        proc.child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }

  #wire(proc: PiProcess): void {
    const { child } = proc;
    const decoder = new LineDecoder();
    child.stdout.on('data', (chunk: Buffer) => {
      let lines: string[];
      try {
        lines = decoder.push(chunk);
      } catch (error) {
        proc.stderr += `\n[nullcode] dropped stdout: ${errorMessage(error)}`;
        return;
      }
      for (const line of lines) proc.client.handleLine(line);
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      proc.stderr = (proc.stderr + text).slice(-STDERR_TAIL);
    });
    // EPIPE on stdin after the child died: the exit handler reports it.
    child.stdin.on('error', () => {});
    proc.client.onEvent((event) => this.#onEvent(proc, event));
    child.once('exit', (code, signal) => {
      proc.phase = 'exited';
      proc.streaming = false;
      proc.client.close({ code: 'pi-exited', message: `pi exited (${signal ?? code})` });
      this.#processes.delete(proc);
      this.emit('status', { process: proc });
      if (!proc.stopping) this.emit('crashed', { process: proc, code, signal, stderr: proc.stderr });
    });
  }

  #onEvent(proc: PiProcess, event: PiEvent): void {
    if (isUiRequest(event) && event.method === 'notify' && typeof event.message === 'string') {
      if (proc.takeReply(event.message)) return;
      const pushed = parseEvent(event.message);
      if (pushed) {
        // Events of other channels, and malformed ones, are dropped: never shown as a notify.
        if (pushed.channel === SUBAGENT_CHANNEL && isSnapshot(pushed.value)) {
          proc.subagents.set(pushed.value.id, pushed.value.status);
          this.emit('event', { process: proc, event: { type: 'subagent', snapshot: pushed.value } });
        } else if (pushed.channel === TASKS_CHANNEL && Array.isArray(pushed.value) && pushed.value.every(isTask)) {
          this.emit('event', { process: proc, event: { type: 'tasks', tasks: pushed.value } });
        } else if (pushed.channel === BROWSER_CHANNEL && isBrowserRequest(pushed.value)) {
          this.emit('browser', { process: proc, request: pushed.value });
        }
        return;
      }
    }
    let forwarded = event;
    switch (event.type) {
      case 'agent_start':
        if (!proc.streaming) {
          proc.streaming = true;
          this.emit('status', { process: proc });
        }
        break;
      case 'agent_settled':
        proc.streaming = false;
        this.emit('status', { process: proc });
        break;
      case 'agent_end': {
        const messages = 'messages' in event ? event.messages : undefined;
        forwarded = { type: 'agent_end', willRetry: event.willRetry === true, messageCount: Array.isArray(messages) ? messages.length : 0 };
        break;
      }
      case 'thinking_level_changed':
        if (proc.state) proc.state = { ...proc.state, thinkingLevel: event.level };
        break;
      case 'session_info_changed':
        if (proc.state) proc.state = event.name ? { ...proc.state, sessionName: event.name } : withoutName(proc.state);
        break;
      default:
        // Other events need no host bookkeeping.
        break;
    }
    this.emit('event', { process: proc, event: forwarded });
  }
}

function withoutName(state: PiState): PiState {
  const { sessionName: _dropped, ...rest } = state;
  return rest;
}
