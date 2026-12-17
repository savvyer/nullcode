/**
 * Background processes (src/shared/processes.ts): pi's `bash` tool with a `background` option, the
 * `bash_stop` tool, and the processes a `bash` command leaves running.
 *
 * - `bash` stays pi's own: this override runs pi's tool definition with pi's local shell operations,
 *   so output, truncation, timeouts and the shell settings work as before. A background call runs
 *   them on an abort signal of its own, waits `EARLY_MS` for the command to fail fast, and returns
 *   what it printed so far; the rest goes to its log.
 * - pi's operations do not tell the shell's pid: it is taken from Node's `child_process`
 *   diagnostics channel, in the async context of the call. On POSIX pi spawns the shell detached,
 *   so its pid is its process group, and a group that outlives the shell is what the command left running.
 * - Process-wide on `globalThis`: pi re-imports extensions for every runtime it builds. The
 *   processes stay with the pi process when it switches sessions (fork, clone) and end when it quits.
 *   Subagents load their own instance (subagents.ts) on the same list.
 * - Whoever started a process is told when it ends: the session with a message that starts a turn
 *   (wake.ts), a subagent while its run lasts. A stop by the user leaves a note that starts none;
 *   one by the agent needs none.
 */
import { createBashToolDefinition, createLocalBashOperations, type AgentToolResult, type BashOperations, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import { processLogFile } from '../../src/main/session-paths.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { eventMessage, NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';
import {
  GONE_MESSAGE,
  LIST_COMMAND,
  MAX_ENDED,
  MAX_LOG_BYTES,
  MAX_RUNNING,
  PROCESSES_CHANNEL,
  RESULT_MESSAGE,
  STOP_COMMAND,
  STOP_TOOL,
  type ListReply,
  type ProcessSnapshot,
  type StopReply,
  type StoppedBy,
} from '../../src/shared/processes.ts';
import { sessionsDirFromEnv } from './env.ts';
import { tellSession, type WakeMessage } from './wake.ts';

/** A background command that fails within this time returns its result like any `bash` call. */
const EARLY_MS = 1500;
/** A process group still there this long after its shell exited was left running on purpose. */
const LEFT_GRACE_MS = 300;
const LEFT_POLL_MS = 1000;
/** After SIGTERM, how long a process group may take before it is killed. */
const STOP_GRACE_MS = 1000;
/** What of the end of a log the agent is told. */
const TAIL_BYTES = 4096;
const TAIL_LINES = 30;
const MAX_COMMAND = 2000;
const POSIX = process.platform !== 'win32';

interface Proc {
  snapshot: ProcessSnapshot;
  /** Ends a `bash` process (pi kills its process tree); null once it ended, and for `left`. */
  abort: AbortController | null;
  fd: number | null;
  written: number;
  /** Tells whoever started it how it ended; null when nobody is to be told. */
  tell: ((message: WakeMessage, wake: boolean) => void) | null;
  /** Ended while its call still waited: the call returned the result. */
  quiet: boolean;
  ended: Promise<void>;
}

interface State {
  procs: Map<string, Proc>;
  /** Reports the list to the main process; set by the session's instance. */
  publish: ((list: ProcessSnapshot[]) => void) | null;
  poll: ReturnType<typeof setInterval> | null;
  /** The shell a `bash` call spawned, by the async context of the call. */
  spawns: AsyncLocalStorage<{ child?: ChildProcess }>;
}

const KEY = Symbol.for('nullcode.processes');

function state(): State {
  const stash = globalThis as { [KEY]?: State };
  if (stash[KEY]) return stash[KEY];
  const spawns = new AsyncLocalStorage<{ child?: ChildProcess }>();
  subscribe('child_process', (message) => {
    const slot = spawns.getStore();
    // The last one is the shell: pi may run `which` or `where` first to find it.
    if (slot) slot.child = (message as { process: ChildProcess }).process;
  });
  return (stash[KEY] = { procs: new Map(), publish: null, poll: null, spawns });
}

const list = (): ProcessSnapshot[] => [...state().procs.values()].map((p) => p.snapshot);

function publish(): void {
  state().publish?.(list());
}

function running(): Proc[] {
  return [...state().procs.values()].filter((p) => p.snapshot.status === 'running');
}

/** Drops the oldest ended processes past `MAX_ENDED`. */
function trim(): void {
  const { procs } = state();
  const ended = [...procs.values()].filter((p) => p.snapshot.status !== 'running');
  for (const p of ended.slice(0, Math.max(0, ended.length - MAX_ENDED))) procs.delete(p.snapshot.id);
}

/** Members of the group are still there; EPERM: one runs as another user (sudo), but runs. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** The end of a log as the agent reads it: plain text, at most `TAIL_LINES` lines. */
export function logTail(file: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = stripVTControlCharacters(buffer.toString('utf8')).replace(/\r\n/g, '\n').split('\n').map((line) => line.split('\r').at(-1)!);
    if (lines.at(-1) === '') lines.pop();
    // A partial first line, unless the whole log is here.
    if (size > buffer.length) lines.shift();
    return lines.slice(-TAIL_LINES).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function firstLine(command: string): string {
  const line = command.trim().split('\n')[0] ?? '';
  return line.length > 200 ? `${line.slice(0, 200)}…` : line;
}

/** What the agent reads when a process ended. */
function resultText(p: Proc): string {
  const s = p.snapshot;
  const how = s.status === 'exited' ? (s.exitCode === null ? 'failed to run' : `exited with code ${s.exitCode}`)
    : s.stoppedBy === 'timeout' ? 'was stopped at its timeout'
      : s.stoppedBy === 'limit' ? `was stopped: its output passed ${MAX_LOG_BYTES / 1024 ** 3} GB`
        : 'was stopped by the user';
  const tail = s.log ? logTail(s.log) : '';
  return [
    `<background_result id="${s.id}">`,
    `The background command \`${firstLine(s.command)}\` ${how}.`,
    ...(tail ? ['Last output:', tail] : ['It printed nothing.']),
    ...(s.log ? [`Full output: ${s.log}`] : []),
    '</background_result>',
  ].join('\n');
}

function settle(p: Proc, outcome: { exitCode: number | null } | { error: unknown }): void {
  const s = p.snapshot;
  if ('error' in outcome && !s.stoppedBy) {
    const text = errorMessage(outcome.error);
    if (text.startsWith('timeout:')) s.stoppedBy = 'timeout';
  }
  s.status = s.stoppedBy ? 'stopped' : 'exited';
  s.exitCode = 'exitCode' in outcome ? outcome.exitCode : null;
  s.endedAt = Date.now();
  p.abort = null;
  if (p.fd !== null) closeSync(p.fd);
  p.fd = null;
  publish();
  trim();
  if (p.quiet || !p.tell || s.stoppedBy === 'agent' || s.stoppedBy === 'quit') return;
  p.tell({ customType: RESULT_MESSAGE, content: resultText(p), display: true, details: { id: s.id, status: s.status, exitCode: s.exitCode, stoppedBy: s.stoppedBy, command: firstLine(s.command) } }, s.stoppedBy !== 'user');
}

function write(p: Proc, data: Buffer): void {
  if (p.fd === null) return;
  writeSync(p.fd, data);
  p.written += data.length;
  if (p.written > MAX_LOG_BYTES && p.snapshot.status === 'running') void stop(p, 'limit');
}

/** Ends a process: SIGTERM to its group first where there is one, so servers can close. */
async function stop(p: Proc, by: StoppedBy): Promise<void> {
  const s = p.snapshot;
  if (s.status !== 'running') return;
  s.stoppedBy = by;
  if (s.kind === 'left') {
    if (s.pid !== null) {
      signalGroup(s.pid, 'SIGTERM');
      for (let waited = 0; waited < STOP_GRACE_MS && groupAlive(s.pid); waited += 50) await delay(50);
      if (groupAlive(s.pid)) signalGroup(s.pid, 'SIGKILL');
    }
    s.status = 'stopped';
    s.endedAt = Date.now();
    publish();
    trim();
    return;
  }
  if (POSIX && s.pid !== null) {
    signalGroup(s.pid, 'SIGTERM');
    const ended = await Promise.race([p.ended.then(() => true), delay(STOP_GRACE_MS, false)]);
    if (ended) return;
  }
  p.abort?.abort();
  await p.ended;
}

function pollLeft(): void {
  const st = state();
  const left = running().filter((p) => p.snapshot.kind === 'left');
  for (const p of left) {
    if (p.snapshot.pid !== null && groupAlive(p.snapshot.pid)) continue;
    p.snapshot.status = 'gone';
    p.snapshot.endedAt = Date.now();
    publish();
    trim();
  }
  if (running().some((p) => p.snapshot.kind === 'left')) return;
  if (st.poll) clearInterval(st.poll);
  st.poll = null;
}

function newId(): string {
  return `bg-${randomBytes(4).toString('hex')}`;
}

function snapshotOf(id: string, command: string, kind: ProcessSnapshot['kind'], toolCallId: string, subagent: string | null, log: string | null, pid: number | null): ProcessSnapshot {
  return { id, command: command.slice(0, MAX_COMMAND), kind, status: 'running', exitCode: null, stoppedBy: null, pid, log, subagent, toolCallId, startedAt: Date.now(), endedAt: null };
}

/** Records a process group a foreground command left running. */
function adopt(command: string, pid: number, toolCallId: string, subagent: string | null): ProcessSnapshot {
  const st = state();
  const p: Proc = { snapshot: snapshotOf(newId(), command, 'left', toolCallId, subagent, null, pid), abort: null, fd: null, written: 0, tell: null, quiet: false, ended: Promise.resolve() };
  st.procs.set(p.snapshot.id, p);
  st.poll ??= setInterval(pollLeft, LEFT_POLL_MS).unref();
  publish();
  return p.snapshot;
}

async function leftRunning(child: ChildProcess | undefined): Promise<number | null> {
  const pid = child?.pid;
  if (!POSIX || pid === undefined || !groupAlive(pid)) return null;
  await delay(LEFT_GRACE_MS);
  return groupAlive(pid) ? pid : null;
}

type BashArgs = Parameters<ReturnType<typeof createBashToolDefinition>['execute']>;
type BashResult = AgentToolResult<unknown> & { structuredContent?: unknown; isError?: boolean };

function appendText(result: BashResult, note: string, replaceEmpty: boolean): BashResult {
  const content = [...result.content];
  const at = content.findLastIndex((c) => c.type === 'text');
  const last = at >= 0 ? content[at] : undefined;
  if (last?.type === 'text') {
    const text = replaceEmpty && last.text === '(no output)' ? '' : last.text.replace(/\n+$/, '');
    content[at] = { type: 'text', text: text ? `${text}\n\n${note}` : note };
  } else content.push({ type: 'text', text: note });
  return { ...result, content };
}

const withProcess = (details: unknown, s: ProcessSnapshot) => ({ ...(isRecord(details) ? details : {}), process: { id: s.id, command: firstLine(s.command) } });

interface Options {
  /** The subagent this instance belongs to; null for the session's own. */
  subagent: string | null;
  /** The top-level session, whose data folder holds the logs. */
  rootId(ctx: ExtensionContext): string;
}

const BACKGROUND_PARAM = 'Return at once and let it run: for servers, watchers, long tests or builds. A message with its last output arrives when it ends. Use this, not & or nohup.';

export function createProcesses(options: Options): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const base = createBashToolDefinition(process.cwd());
    const params = base.parameters as unknown as { properties: Record<string, unknown> };
    const outputSchema = base.outputSchema as unknown as { required?: string[]; properties: Record<string, unknown> } | undefined;

    const tell = (message: WakeMessage, wake: boolean): void => {
      if (!options.subagent) return tellSession(message, wake);
      try {
        pi.sendMessage(message, { deliverAs: 'followUp', triggerTurn: wake });
      } catch {
        // The subagent's run ended: its session is gone, and the panel still shows how the process ended.
      }
    };

    // Typed loosely: its details and structured result add to pi's.
    pi.registerTool({
      ...base,
      parameters: { ...params, properties: { ...params.properties, background: { type: 'boolean', description: BACKGROUND_PARAM } } } as never,
      // A background call reports its id instead of an exit code.
      ...(outputSchema ? { outputSchema: { ...outputSchema, required: outputSchema.required?.filter((k) => k !== 'exit_code'), properties: { ...outputSchema.properties, background_id: { type: 'string', description: 'Set while the command runs in the background.' } } } as never } : {}),
      async execute(toolCallId: string, raw: unknown, signal: AbortSignal | undefined, onUpdate: BashArgs[3], ctx: BashArgs[4]) {
        const { command, timeout, background } = raw as { command: string; timeout?: number; background?: boolean };
        const settings = pi.getSettings();
        const local = createLocalBashOperations(settings.shellPath ? { shellPath: settings.shellPath } : undefined);
        const shell = { ...(settings.shellPath ? { shellPath: settings.shellPath } : {}), ...(settings.shellCommandPrefix ? { commandPrefix: settings.shellCommandPrefix } : {}) };
        const st = state();
        const slot: { child?: ChildProcess } = {};
        const args = { command, ...(timeout !== undefined ? { timeout } : {}) };

        if (!background) {
          const operations: BashOperations = { exec: (c, cwd, o) => st.spawns.run(slot, () => local.exec(c, cwd, o)) };
          const result = await createBashToolDefinition(ctx.cwd, { ...shell, operations }).execute(toolCallId, args, signal, onUpdate, ctx) as BashResult;
          const pid = await leftRunning(slot.child);
          if (pid === null) return result;
          const s = adopt(command, pid, toolCallId, options.subagent);
          const note = `[It left processes running in the background as ${s.id} (process group ${pid}). You are not told when they end; ${STOP_TOOL} with this id stops them.]`;
          return { ...appendText(result, note, false), details: withProcess(result.details, s) };
        }

        if (running().length >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} background commands are already running; stop one with ${STOP_TOOL} first.`);
        const id = newId();
        const log = processLogFile(sessionsDirFromEnv(), options.rootId(ctx), id);
        let started: Proc | null = null;
        const operations: BashOperations = {
          exec: async (c, cwd, o) => {
            mkdirSync(path.dirname(log), { recursive: true });
            let done!: () => void;
            const p: Proc = {
              snapshot: snapshotOf(id, command, 'bash', toolCallId, options.subagent, log, null),
              abort: new AbortController(),
              fd: openSync(log, 'a', 0o600),
              written: 0,
              tell,
              quiet: false,
              ended: new Promise((resolve) => { done = resolve; }),
            };
            st.procs.set(id, p);
            publish();
            let early = true;
            const run = st.spawns.run(slot, () => local.exec(c, cwd, {
              onData: (data) => {
                write(p, data);
                if (early) o.onData(data);
              },
              signal: p.abort!.signal,
              ...(o.timeout !== undefined ? { timeout: o.timeout } : {}),
              ...(o.env ? { env: o.env } : {}),
            }));
            const outcome = run.then((r) => ({ exitCode: r.exitCode }), (error: unknown) => ({ error }));
            void outcome.then((r) => {
              // Before the call's own wait sees it: the call then returns the result itself.
              if (early) p.quiet = true;
              settle(p, r);
              done();
            });
            // The user stopping the turn leaves the command running: the call returns as for a slow one.
            const aborted = new Promise<null>((resolve) => signal?.addEventListener('abort', () => resolve(null), { once: true }));
            const first = await Promise.race([outcome, delay(EARLY_MS, null), aborted]);
            early = false;
            p.snapshot.pid = POSIX ? (slot.child?.pid ?? null) : null;
            if (first) {
              if ('error' in first) throw first.error;
              return first;
            }
            started = p;
            publish();
            return { exitCode: 0 };
          },
        };
        const result = await createBashToolDefinition(ctx.cwd, { ...shell, operations }).execute(toolCallId, args, undefined, onUpdate, ctx) as BashResult;
        const p = started as Proc | null;
        if (!p) return result;
        const s = p.snapshot;
        const note = `Still running in the background as ${s.id}${s.pid !== null ? ` (process group ${s.pid})` : ''}; its output goes to ${log}. A message with its last output arrives when it ends: do not poll, sleep or read the log just to wait for it. ${STOP_TOOL} with this id stops it.`;
        const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
        const { exit_code: _running, ...rest } = structured;
        return { ...appendText(result, note, true), details: withProcess(result.details, s), structuredContent: { ...rest, full_output_path: log, background_id: s.id } };
      },
    } as unknown as typeof base);

    pi.registerTool({
      name: STOP_TOOL,
      label: 'Stop background command',
      description: 'Stop a command running in the background, by the id bash gave it.',
      parameters: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } } as never,
      async execute(_toolCallId, raw) {
        const { id } = raw as { id: string };
        const p = state().procs.get(id);
        if (!p || p.snapshot.status !== 'running') {
          const others = running().map((r) => `${r.snapshot.id} \`${firstLine(r.snapshot.command)}\``);
          throw new Error(`No background command ${id} is running. ${others.length ? `Running: ${others.join(', ')}.` : 'None is running.'}`);
        }
        await stop(p, 'agent');
        return { content: [{ type: 'text', text: `Stopped ${id}.` }], details: { id } };
      },
    });

    if (options.subagent) return;

    /** A note about processes of the transcript that are gone, for the next run. */
    let gone: WakeMessage | null = null;

    pi.on('session_start', (_event, ctx) => {
      const st = state();
      st.publish = (processes) => ctx.ui.notify(eventMessage(PROCESSES_CHANNEL, processes), 'info');
      if (st.procs.size > 0) publish();
      gone = goneNote(ctx);
    });

    pi.on('before_agent_start', () => {
      const note = gone;
      gone = null;
      return note ? { message: note } : undefined;
    });

    pi.on('session_shutdown', async (event) => {
      const st = state();
      st.publish = null;
      if (event.reason !== 'quit') return;
      // Waited for, with a cap: on Windows pi's exit would end the shells before taskkill finds their children.
      await Promise.race([Promise.all(running().map((p) => stop(p, 'quit'))), delay(2 * STOP_GRACE_MS)]);
    });

    const reply = (ctx: ExtensionContext, nonce: string, value: ListReply | StopReply) => ctx.ui.notify(replyMessage(nonce, value), 'info');

    pi.registerCommand(LIST_COMMAND, {
      description: 'nullcode: list background processes',
      handler: async (args, ctx) => {
        const nonce = args.trim();
        if (NONCE.test(nonce)) reply(ctx, nonce, { ok: true, processes: list() });
      },
    });

    pi.registerCommand(STOP_COMMAND, {
      description: 'nullcode: stop a background process',
      handler: async (args, ctx) => {
        const [nonce = '', id = ''] = args.trim().split(/\s+/);
        if (!NONCE.test(nonce)) return;
        const p = state().procs.get(id);
        if (!p) return reply(ctx, nonce, { ok: false, code: 'not-found', message: `no background process ${id}` });
        await stop(p, 'user');
        reply(ctx, nonce, { ok: true, snapshot: p.snapshot });
      },
    });
  };
}

/**
 * Processes the session's transcript started that this pi process does not have and nothing said
 * ended: they ended with an earlier pi process, so the model must not count on them.
 */
function goneNote(ctx: ExtensionContext): WakeMessage | null {
  const started = new Map<string, string>();
  const ended = new Set<string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    if (entry.type === 'message' && entry.message.role === 'toolResult') {
      const p = isRecord(entry.message.details) ? entry.message.details['process'] : undefined;
      if (isRecord(p) && typeof p['id'] === 'string') started.set(p['id'], String(p['command'] ?? ''));
      const stopped = entry.message.toolName === STOP_TOOL && isRecord(entry.message.details) ? entry.message.details['id'] : undefined;
      if (typeof stopped === 'string') ended.add(stopped);
    } else if (entry.type === 'custom_message' && (entry.customType === RESULT_MESSAGE || entry.customType === GONE_MESSAGE) && isRecord(entry.details)) {
      const ids = entry.details['ids'] ?? [entry.details['id']];
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') ended.add(id);
    }
  }
  const procs = state().procs;
  const lost = [...started].filter(([id]) => !ended.has(id) && !procs.has(id));
  if (lost.length === 0) return null;
  const content = `Automatic note, not from the user; do not mention it. These background commands are no longer running (the app closed or the session stopped since): ${lost.map(([id, command]) => `${id} \`${command}\``).join(', ')}. Start them again if you still need them.`;
  return { customType: GONE_MESSAGE, content, display: false, details: { id: lost[0]![0], ids: lost.map(([id]) => id) } };
}

/** The session's own instance. */
export default createProcesses({ subagent: null, rootId: (ctx) => ctx.sessionManager.getSessionId() });
