/**
 * Lifecycle of a `PiProcess`: `starting` (spawned, waiting for the first `get_state`) → `ready`
 * → `exited`. A process that exits without `stop()` emits `crashed`. How a process starts is the
 * launcher's business: a utility process in the app (src/main/pi/utility.ts), plain Node in tests.
 * Replies of nullcode's extension commands (src/shared/extension-rpc.ts) are taken out of the
 * event stream here and never forwarded.
 */
import type { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage, fail, ok, type AppError, type Result } from '../../shared/errors.ts';
import { parseEvent, parseReply } from '../../shared/extension-rpc.ts';
import { isSnapshot, SUBAGENT_CHANNEL, type SubagentSnapshot, type SubagentStatus } from '../../shared/subagents.ts';
import { WAKE_COMMAND, type WakeMode } from '../../shared/wake.ts';
import { isTask, TASKS_CHANNEL } from '../../shared/tasks.ts';
import { BROWSER_CHANNEL, isBrowserRequest, type BrowserRequest } from '../../shared/browser.ts';
import { isProgress, PROGRESS_CHANNEL } from '../../shared/activity.ts';
import { isProcessList, PROCESSES_CHANNEL, type ProcessSnapshot } from '../../shared/processes.ts';
import { dropQueued, moveQueued, type ImageContent, type PiEvent, type PiQueue, type PiState, type QueueMode } from '../../shared/pi-types.ts';
import { Emitter } from '../../shared/emitter.ts';
import { withoutCommands } from '../../shared/attachment-blocks.ts';
import { guestPath, hostPath } from '../sandbox/guest-path.ts';
import { LineDecoder } from './jsonl.ts';
import { DEFAULT_TIMEOUTS_MS, isUiRequest, RpcClient, type PiCommand, type PiCommandMap } from './rpc-client.ts';

export interface StartOptions {
  /** Absolute path of pi's `dist/bundle/rpc-entry.js`. */
  entry: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  /** The container pi runs in (src/main/sandbox/service.ts); `entry`, `args`, `env` and `cwd` are then the container's. */
  container?: string;
}

/** A started pi process: its RPC streams, and how to end it. */
export interface PiChild {
  /** Undefined until the process runs, and for good when it never started. */
  readonly pid: number | undefined;
  /** Ending it is pi's end of input: pi shuts down cleanly. */
  readonly stdin: Writable;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr: NodeJS.ReadableStream;
  /** Asks the process to exit: pi stops its commands first. */
  terminate(): void;
  /** Ends the process at once; it cannot ignore this. */
  kill(): void;
  onExit(listener: (code: number | null, signal: string | null) => void): void;
  /** The process could not start or failed fatally. */
  onError(listener: (error: Error) => void): void;
}

export type PiLauncher = (options: StartOptions) => PiChild;

export interface HostEvents {
  /** A pi record other than a response or a nullcode reply. `agent_end.messages` is replaced by `messageCount`. */
  event: { process: PiProcess; event: PiEvent };
  /** `isStreaming` flipped (agent_start / agent_settled) or the process became ready or exited. */
  status: { process: PiProcess };
  /** `process.state` changed (a `get_state` answer, or an effort or name change pi announced). */
  state: { process: PiProcess };
  /** The process answered every request, and no turn is to follow. */
  drained: { process: PiProcess };
  /** A browser tool call (src/shared/browser.ts); the answer goes back with `callExtension`. */
  browser: { process: PiProcess; request: BrowserRequest };
  /** The process exited without `stop()`; `working`: something ended with it. */
  crashed: { process: PiProcess; code: number | null; signal: string | null; stderr: string; working: boolean };
}

export interface HostOptions {
  launch: PiLauncher;
  /** After closing stdin, wait this long before SIGTERM (default 3 s), then as long again before SIGKILL. */
  stopGraceMs?: number;
}

const STDERR_TAIL = 16 * 1024;
const START_TIMEOUT_MS = 30_000;
let nextHandle = 1;

export class PiProcess {
  /** Stable id of this child (sessions change on fork/clone; the process does not). */
  readonly handle: string;
  readonly options: StartOptions;
  readonly client: RpcClient;
  readonly child: PiChild;
  /** True between `agent_start` and `agent_settled`. */
  streaming = false;
  readonly subagents = new Map<string, SubagentStatus>();
  /** Background processes (src/shared/processes.ts) as the extension last reported them; they belong to the process, not to one session. */
  processes: ProcessSnapshot[] = [];
  /** A compaction runs: a `/compact` of the user's is model work outside a run. */
  compacting = false;
  phase: 'starting' | 'ready' | 'exited' = 'starting';
  /** Set by `stop()`: the exit is expected. */
  stopping = false;
  stderr = '';
  readonly exited: Promise<{ code: number | null; signal: string | null }>;
  #replyWaiters = new Map<string, (text: string) => void>();
  #state: PiState | null = null;
  readonly #onState: (proc: PiProcess) => void;
  #queued: PiQueue = { steering: [], followUp: [] };
  /** Pictures of the queued messages by text (`withoutCommands`): pi gives back only the text. Messages with the same one (pasted pictures share a name) in the order they were sent. */
  readonly #queuedImages = new Map<string, ImageContent[][]>();
  /** The queue is being taken out and put back: its states in between are not announced. */
  #requeueing = false;
  /** Settles when `#requeue` is done with the queue; null while none runs. */
  #moving: Promise<void> | null = null;
  /** The user stopped the turn while the queue was being moved. */
  #aborted = false;
  /** Messages wait since before or during a `/compact`, after which nothing makes pi go on with them. */
  #queuedInCompaction = false;
  readonly #onQueue: (proc: PiProcess) => void;

  constructor(options: StartOptions, child: PiChild, onState: (proc: PiProcess) => void, onQueue: (proc: PiProcess) => void) {
    this.handle = `pi${nextHandle++}`;
    this.options = options;
    this.child = child;
    this.#onState = onState;
    this.#onQueue = onQueue;
    this.client = new RpcClient(child.stdin, `${this.handle}-`);
    this.exited = new Promise((resolve) => child.onExit((code, signal) => resolve({ code, signal })));
  }

  /** The latest `get_state` answer, patched on the effort and name events pi announces. */
  get state(): PiState | null {
    return this.#state;
  }

  set state(next: PiState | null) {
    if (next?.sessionId !== this.#state?.sessionId) {
      // A replaced session ended the old one's subagents (pi-package/extensions/subagents.ts) and its queue.
      this.subagents.clear();
      this.#queued = { steering: [], followUp: [] };
      this.#queuedImages.clear();
    }
    this.#state = next;
    this.#onState(this);
  }

  /** Messages waiting in pi's queue; pi reports it only when it changes. */
  get queued(): PiQueue {
    return this.#queued;
  }

  set queued(next: PiQueue) {
    this.#queued = next;
    if (this.#requeueing) return;
    this.#dropImages();
    this.#onQueue(this);
  }

  #dropImages(): void {
    const queued = [...this.#queued.steering, ...this.#queued.followUp].map(withoutCommands);
    for (const [text, sent] of this.#queuedImages) {
      const left = queued.filter((q) => q === text).length;
      // Of messages with the same text the model gets the older first.
      if (left === 0) this.#queuedImages.delete(text);
      else sent.splice(0, sent.length - left);
    }
  }

  /** Subagents outlive the turn that started them. */
  get subagentsRunning(): number {
    let n = 0;
    for (const status of this.subagents.values()) if (status === 'running') n++;
    return n;
  }

  /** A turn runs or a subagent works: the process must not be stopped, restarted or have its session replaced. */
  get busy(): boolean {
    return this.streaming || this.subagentsRunning > 0;
  }

  /** Busy, or background processes run, which a stop or restart would end. */
  get held(): boolean {
    return this.busy || this.processes.some((p) => p.status === 'running');
  }

  /** The session pi currently runs (changes after fork, clone, new and switch). */
  get sessionId(): string | null {
    return this.#state?.sessionId ?? null;
  }

  request<K extends PiCommand>(type: K, fields: PiCommandMap[K]['req'], timeoutMs?: number): Promise<Result<PiCommandMap[K]['res']>> {
    return this.client.request(type, fields, timeoutMs);
  }

  /** A user's message: it starts a turn, or steers the running one. pi may compact before it answers. */
  async prompt(message: string, images: ImageContent[]): Promise<Result<PiCommandMap['prompt']['res']>> {
    const fields = { message, ...(images.length > 0 ? { images } : {}) };
    let result = await this.request('prompt', { ...fields, streamingBehavior: 'steer' }, DEFAULT_TIMEOUTS_MS.compact);
    const compaction = !result.ok && result.error.code === 'busy';
    if (compaction) {
      // pi refuses a prompt during a `/compact`, but queues one as in a turn.
      this.#queuedInCompaction = true;
      result = await this.request('steer', fields);
    }
    if (result.ok && result.value.disposition === 'queued' && images.length > 0) {
      const text = withoutCommands(message);
      this.#queuedImages.set(text, [...this.#queuedImages.get(text) ?? [], images]);
      // The model may have got it before pi's answer was read.
      if (!this.#requeueing) this.#dropImages();
    }
    // The compaction may have ended before pi had the message.
    if (compaction && !this.compacting) await this.sendAfterCompaction();
    return result;
  }

  /** Starts a turn with the messages that waited for a `/compact` that is over; false when there are none, or the user stopped it. */
  async sendAfterCompaction(): Promise<boolean> {
    if (!this.#queuedInCompaction) return false;
    this.#queuedInCompaction = false;
    return (await this.#requeue((queue) => queue, 'go-on')).ok;
  }

  async abort(): Promise<Result<undefined>> {
    this.#aborted = true;
    this.#queuedInCompaction = false;
    // After a command it stops, pi would still take the steering messages into the session, where nobody answers them.
    if (this.streaming && this.#queued.steering.length > 0) {
      const r = await this.#requeue((queue) => queue, 'abort');
      if (r.ok) return r.value.failure ? { ok: false, error: r.value.failure } : ok(undefined);
    }
    return this.request('abort', {});
  }

  /** Before a `/compact`, for which pi stops the turn without `abort`'s care for the queue: what waits is sent after the compaction. */
  async stopForCompaction(): Promise<Result<undefined>> {
    if (!this.streaming || this.#queued.steering.length + this.#queued.followUp.length === 0) return ok(undefined);
    const stopped = await this.abort();
    if (stopped.ok) this.#queuedInCompaction = true;
    return stopped;
  }

  /** Before pi ends in a turn: takes out what waits, for the same reason as `abort`. The window, while it lives, gives it back to the composer. */
  async emptyQueue(timeoutMs: number): Promise<void> {
    if (!this.streaming || this.#queued.steering.length === 0) return;
    this.#requeueing = true;
    const taken = await this.request('clear_queue', {}, timeoutMs);
    if (!taken.ok) return;
    this.#queued = taken.value;
    this.#onQueue(this);
  }

  /** Holds the results of background work back, or lets them go on (src/shared/wake.ts). */
  backgroundResults(mode: WakeMode): Promise<Result<string>> {
    return this.callExtension(`/${WAKE_COMMAND}`, [mode]);
  }

  /**
   * pi cannot change one queued message, so the whole queue is taken out and sent again. `changed`: `apply` changed pi's queue;
   * `failure`: a message could not be sent again, which happens only after the queue was changed.
   * @param meanwhile `abort`: stop the turn while the queue is out; `go-on`: start a turn with the queue.
   */
  async #requeue(apply: (queue: PiQueue) => PiQueue | null, meanwhile?: 'abort' | 'go-on'): Promise<Result<{ changed: boolean; failure: AppError | null }>> {
    if (this.#requeueing) return fail('busy', 'another queued message is being moved');
    // Before a compaction inside a turn pi has already taken the messages it delivers after it, but still lists them.
    if (this.compacting) return fail('busy', 'the queue cannot be changed during a compaction');
    if (!apply(this.#queued)) return ok({ changed: false, failure: null });
    this.#requeueing = true;
    const moving = Promise.withResolvers<void>();
    this.#moving = moving.promise;
    this.#aborted = meanwhile === 'abort';
    const running = this.streaming || meanwhile === 'go-on';
    try {
      // `clear_queue` also drops the results of subagents and processes, and does not name them.
      const held = await this.backgroundResults('hold');
      if (!held.ok) return held;
      const taken = await this.request('clear_queue', {});
      const aborted = meanwhile === 'abort' ? await this.request('abort', {}) : null;
      const released = await this.backgroundResults(running && !this.#aborted ? 'wake' : 'note');
      if (!taken.ok) return taken;
      // pi may have delivered the message since the window asked.
      const changed = apply(taken.value);
      const queue = changed ?? taken.value;
      let failure = aborted?.ok === false ? aborted.error : released.ok ? null : released.error;
      const all = [...queue.steering, ...queue.followUp].map(withoutCommands);
      const again = new Map<string, number>();
      // One at a time: pi reads the next command before it has queued the last.
      for (const [streamingBehavior, type, messages] of [['steer', 'steer', queue.steering], ['followUp', 'follow_up', queue.followUp]] as const) {
        for (const message of messages) {
          const text = withoutCommands(message);
          const nth = again.get(text) ?? 0;
          again.set(text, nth + 1);
          const sent = this.#queuedImages.get(text);
          // Those the model got while the queue was moved are still listed first.
          const images = sent?.[nth + Math.max(0, sent.length - all.filter((m) => m === text).length)];
          const fields = { message, ...(images ? { images } : {}) };
          // The turn may have ended while the queue was out: only a prompt makes pi go on with it.
          if (running && !this.#aborted && (await this.request('prompt', { ...fields, streamingBehavior }, DEFAULT_TIMEOUTS_MS.compact)).ok) continue;
          const queued = await this.request(type, fields);
          if (!queued.ok) failure = queued.error;
        }
      }
      return ok({ changed: changed !== null, failure });
    } finally {
      this.#requeueing = false;
      // An exited pi has no queue: the window already gave the messages back.
      if (this.phase !== 'exited') this.queued = this.#queued;
      this.#moving = null;
      moving.resolve();
    }
  }

  /**
   * `#requeue` for the user's changes, after a move that still runs: the window shows a stopped turn, and
   * offers to edit what waits, before `abort` has put the queue back.
   */
  async #changeQueue(apply: (queue: PiQueue) => PiQueue | null): Promise<Result<{ changed: boolean; failure: AppError | null }>> {
    // Several may wait for the same move: the first of them starts the next.
    while (this.#moving) await this.#moving;
    return this.#requeue(apply);
  }

  async setQueueMode(text: string, mode: QueueMode): Promise<Result<null>> {
    const r = await this.#changeQueue((queue) => moveQueued(queue, text, mode));
    if (!r.ok) return r;
    return r.value.failure ? { ok: false, error: r.value.failure } : ok(null);
  }

  /** Takes one queued message out of `mode`'s list. A failure to send the others again does not undo the removal, so it comes with it. */
  async dequeue(text: string, mode: QueueMode): Promise<Result<{ removed: boolean; error: AppError | null }>> {
    const r = await this.#changeQueue((queue) => dropQueued(queue, text, mode));
    return r.ok ? ok({ removed: r.value.changed, error: r.value.failure }) : r;
  }

  async refreshState(): Promise<Result<PiState>> {
    const result = await this.client.request('get_state', {});
    if (result.ok) {
      if (result.value.sessionFile) result.value.sessionFile = hostPath(result.value.sessionFile);
      this.state = result.value;
    }
    return result;
  }

  /**
   * Runs a nullcode extension command and returns its notify reply (src/shared/extension-rpc.ts).
   * @param command Command line without the nonce, e.g. `/nc-checkpoints`.
   * @returns The reply JSON text, or a failure when pi answered without a reply.
   */
  async callExtension(command: string, args: string[] = [], timeoutMs?: number): Promise<Result<string>> {
    const nonce = `${this.handle}x${Math.random().toString(36).slice(2, 10)}`;
    let reply: string | null = null;
    this.#replyWaiters.set(nonce, (text) => { reply = text; });
    try {
      const result = await this.request('prompt', { message: [command, nonce, ...args].join(' ') }, timeoutMs);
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

  /** A path of the host's as this pi names it. */
  toPi(file: string): string {
    return this.options.container ? guestPath(file) : file;
  }

  respondUi(response: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean }): void {
    this.client.send({ type: 'extension_ui_response', ...response });
  }
}

/** A subagent's snapshot with its file as the host names it. */
export function hostSnapshot(snapshot: SubagentSnapshot): SubagentSnapshot {
  return snapshot.file ? { ...snapshot, file: hostPath(snapshot.file) } : snapshot;
}

/** A background process with its log as the host names it. */
export function hostProcess(snapshot: ProcessSnapshot): ProcessSnapshot {
  return snapshot.log ? { ...snapshot, log: hostPath(snapshot.log) } : snapshot;
}

export class PiHost extends Emitter<HostEvents> {
  #processes = new Set<PiProcess>();
  readonly #stopGraceMs: number;
  readonly #launch: PiLauncher;

  constructor(options: HostOptions) {
    super();
    this.#launch = options.launch;
    this.#stopGraceMs = options.stopGraceMs ?? 3_000;
  }

  get processes(): PiProcess[] {
    return [...this.#processes];
  }

  /** @returns The process once it answered `get_state`, or `pi-start-failed` with pi's stderr when it exits or stalls first. */
  async start(options: StartOptions): Promise<Result<PiProcess>> {
    let child: PiChild;
    try {
      child = this.#launch(options);
    } catch (error) {
      return { ok: false, error: { code: 'pi-start-failed', message: `spawn failed: ${errorMessage(error)}` } };
    }
    const proc = new PiProcess(options, child, (p) => this.emit('state', { process: p }), (p) => this.emit('event', { process: p, event: { type: 'queue_update', ...p.queued } }));
    this.#processes.add(proc);
    this.#wire(proc);
    const spawnError = new Promise<AppError>((resolve) => child.onError((error) => resolve({ code: 'pi-start-failed', message: `spawn failed: ${error.message}` })));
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

  /** Ends pi's input (pi shuts down cleanly), then SIGTERM, then SIGKILL. */
  async stop(proc: PiProcess): Promise<void> {
    if (proc.phase === 'exited') return;
    proc.stopping = true;
    if (proc.child.pid === undefined) {
      // Not started (yet): a utility process gets its pid only at 'spawn', which may still come,
      // and a failed spawn may never fire 'exit'.
      try {
        proc.child.kill();
      } catch {
      }
      proc.phase = 'exited';
      this.#processes.delete(proc);
      return;
    }
    await proc.emptyQueue(this.#stopGraceMs);
    proc.child.stdin.end();
    const grace = () => delay(this.#stopGraceMs, 'timeout' as const, { ref: false });
    if ((await Promise.race([proc.exited, grace()])) === 'timeout') {
      proc.child.terminate();
      if ((await Promise.race([proc.exited, grace()])) === 'timeout') proc.child.kill();
    }
    await proc.exited;
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.processes.map((proc) => this.stop(proc)));
  }

  /** Last-resort synchronous kill for `process.on('exit')`: no waiting is possible there. */
  killAllSync(): void {
    for (const proc of this.#processes) {
      proc.stopping = true;
      try {
        proc.child.kill();
      } catch {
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
    proc.client.onDrained(() => this.emit('drained', { process: proc }));
    child.onExit((code, signal) => {
      const working = proc.held || proc.compacting;
      proc.phase = 'exited';
      proc.streaming = false;
      proc.compacting = false;
      proc.client.close({ code: 'pi-exited', message: `pi exited (${signal ?? code})` });
      // Its background processes ended with it (pi-package/extensions/processes.ts).
      if (proc.processes.some((p) => p.status === 'running')) {
        const endedAt = Date.now();
        proc.processes = proc.processes.map((p) => (p.status === 'running' ? { ...p, status: 'stopped', stoppedBy: 'quit', endedAt } : p));
        this.emit('event', { process: proc, event: { type: 'processes', processes: proc.processes } });
      }
      this.#processes.delete(proc);
      this.emit('status', { process: proc });
      if (!proc.stopping) this.emit('crashed', { process: proc, code, signal, stderr: proc.stderr, working });
    });
  }

  #onEvent(proc: PiProcess, event: PiEvent): void {
    if (isUiRequest(event) && event.method === 'notify' && typeof event.message === 'string') {
      if (proc.takeReply(event.message)) return;
      const pushed = parseEvent(event.message);
      if (pushed) {
        // Events of other channels, and malformed ones, are dropped: never shown as a notify.
        if (pushed.channel === SUBAGENT_CHANNEL && isSnapshot(pushed.value)) {
          const working = proc.subagentsRunning;
          proc.subagents.set(pushed.value.id, pushed.value.status);
          // A background subagent starts and ends without a run of its caller's.
          if (proc.subagentsRunning !== working) this.emit('status', { process: proc });
          this.emit('event', { process: proc, event: { type: 'subagent', snapshot: hostSnapshot(pushed.value) } });
        } else if (pushed.channel === TASKS_CHANNEL && Array.isArray(pushed.value) && pushed.value.every(isTask)) {
          this.emit('event', { process: proc, event: { type: 'tasks', tasks: pushed.value } });
        } else if (pushed.channel === PROCESSES_CHANNEL && isProcessList(pushed.value)) {
          proc.processes = pushed.value.map(hostProcess);
          this.emit('event', { process: proc, event: { type: 'processes', processes: proc.processes } });
        } else if (pushed.channel === PROGRESS_CHANNEL && isProgress(pushed.value)) {
          this.emit('event', { process: proc, event: { type: 'progress', progress: pushed.value } });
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
      case 'compaction_start':
      case 'compaction_end':
        proc.compacting = event.type === 'compaction_start';
        this.emit('status', { process: proc });
        break;
      case 'queue_update':
        // Announced by `onQueue`.
        proc.queued = { steering: event.steering, followUp: event.followUp };
        return;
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
        break;
    }
    this.emit('event', { process: proc, event: forwarded });
  }
}

function withoutName(state: PiState): PiState {
  const { sessionName: _dropped, ...rest } = state;
  return rest;
}
