/**
 * Background processes (src/shared/processes.ts): pi's `bash` tool with a `background` option, the
 * background commands' part of `background_stop` (background.ts), and the processes a `bash`
 * command leaves running.
 *
 * - `bash` stays pi's own: this override runs pi's tool definition with pi's local shell operations,
 *   so output, truncation and the shell settings work as before. A background call runs them on an
 *   abort signal of its own, waits `EARLY_MS` for the command to fail fast, and returns what it
 *   printed so far; the rest goes to its log.
 * - A foreground command still running at its `timeout` goes on the same way, as OpenCode's does,
 *   instead of being killed: its call returns as a background call would. In a codemode script the
 *   call fails instead: a script would take a result without an exit code for a finished command's.
 * - pi has no default timeout, so a command that never ends would hold the turn for good. Ours has one.
 * - pi's operations do not tell the shell's pid: it is taken from Node's `child_process`
 *   diagnostics channel, in the async context of the call. On POSIX pi spawns the shell detached,
 *   so its pid is its process group, and a group that outlives the shell is what the command left running.
 * - Process-wide on `globalThis`: pi re-imports extensions for every runtime it builds. The
 *   processes stay with the pi process when it switches sessions (fork, clone) and end when it quits.
 *   Subagents load their own instance (subagents.ts) on the same list.
 * - Whoever started a process is told when it ends: the session with a message that starts a turn
 *   (wake.ts), a subagent while its run lasts, and that lasts as long as a command moved to the
 *   background (`movedBy`, subagents.ts). A stop by the user leaves a note that starts none, except
 *   in a subagent that waits for the command; one by the agent needs none.
 */
import { createBashToolDefinition, createLocalBashOperations, type AgentToolResult, type BashOperations, type ExtensionAPI, type ExtensionContext, type ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { subscribe } from 'node:diagnostics_channel';
import { closeSync, fstatSync, mkdirSync, openSync, readSync, writeSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { processLogFile } from '../../src/main/session-paths.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { eventMessage, NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { AUTO_NOTE } from '../../src/shared/prompt.ts';
import {
  firstLine,
  GONE_MESSAGE,
  isStopTool,
  MAX_ENDED,
  MAX_LOG_BYTES,
  MAX_RUNNING,
  PROCESSES_CHANNEL,
  RESULT_MESSAGE,
  STOP_COMMAND,
  STOP_TOOL,
  type ProcessSnapshot,
  type StopReply,
  type StoppedBy,
} from '../../src/shared/processes.ts';
import { terminalText } from '../../src/shared/terminal.ts';
import { backgroundRecord, recordBackground, registerStopTool, setBackgroundKind } from './background.ts';
import { sessionsDirFromEnv } from './env.ts';
import { tellSession, type WakeMessage } from './wake.ts';

/** A background command that fails within this time returns its result like any `bash` call. */
const EARLY_MS = 1500;
/** How often a command past its timeout looks for room in the background. */
const ROOM_POLL_MS = 1000;
/** A process group still there this long after its shell exited was left running on purpose. */
const LEFT_GRACE_MS = 300;
const LEFT_POLL_MS = 1000;
/** After SIGTERM, how long a process group may take before it is killed. */
const STOP_GRACE_MS = 1000;
/** What of the end of a log the agent is told. */
const TAIL_BYTES = 4096;
const TAIL_LINES = 30;
/** What a script's error shows of the output of a command that goes on. */
const SCRIPT_TAIL_CHARS = 2000;
const MAX_COMMAND = 2000;
/** What a foreground command printed before its timeout that its log keeps, should it move to the background. */
const PENDING_BYTES = 1024 ** 2;
const POSIX = process.platform !== 'win32';

interface Proc {
  snapshot: ProcessSnapshot;
  /** Ends a `bash` process (pi kills its process tree); null for `left`. */
  abort: AbortController | null;
  fd: number | null;
  written: number;
  /** Tells whoever started it how it ended; null when nobody is to be told, as when its call returned the result. */
  tell: ((message: WakeMessage, wake: boolean) => void) | null;
  ended: Promise<void>;
  /** Moved to the background at its timeout: the agent wanted its result, unlike a server's. */
  moved: boolean;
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

function publish(): void {
  const st = state();
  st.publish?.([...st.procs.values()].map((p) => p.snapshot));
}

function running(): Proc[] {
  return [...state().procs.values()].filter((p) => p.snapshot.status === 'running');
}

/** Whether a command the subagent started since then outlasted its timeout and still runs. One of an earlier run reports to a session that is gone. */
export function movedBy(subagent: string, since: number): boolean {
  return running().some((p) => p.moved && p.snapshot.subagent === subagent && p.snapshot.startedAt >= since);
}

/**
 * Ends the commands of a stopped subagent that moved to the background: it wanted their results, and
 * nobody else gets them. What it started in the background on purpose goes on.
 */
export async function stopMoved(subagent: string, by: StoppedBy): Promise<void> {
  await Promise.all(running().filter((p) => p.moved && p.snapshot.subagent === subagent).map((p) => {
    p.tell = null;
    return stop(p, by);
  }));
}

const label = (id: string, command: string): string => `${id} \`${firstLine(command)}\``;

/** What a subagent started that still runs, for its caller: nobody else hears of it. */
export function runningOf(subagent: string): string[] {
  return running().filter((p) => p.snapshot.subagent === subagent && !p.snapshot.stoppedBy).map((p) => label(p.snapshot.id, p.snapshot.command));
}

/** Records how a process ended, drops the oldest ended ones past `MAX_ENDED`, and reports the list. */
function end(p: Proc, status: Exclude<ProcessSnapshot['status'], 'running'>): void {
  p.snapshot.status = status;
  p.snapshot.endedAt = Date.now();
  const { procs } = state();
  const ended = [...procs.values()].filter((q) => q.snapshot.status !== 'running').sort((a, b) => a.snapshot.endedAt! - b.snapshot.endedAt!);
  for (const q of ended.slice(0, Math.max(0, ended.length - MAX_ENDED))) procs.delete(q.snapshot.id);
  publish();
}

/** The process, or with a negative id members of its group, is still there; EPERM: one runs as another user (sudo), but runs. */
function alive(id: number): boolean {
  try {
    process.kill(id, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const groupAlive = (pid: number): boolean => alive(-pid);

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch {
    // Already gone.
  }
}

/** Waits for a group that got SIGTERM to end, and kills it after `STOP_GRACE_MS`. */
async function endGroup(pid: number): Promise<void> {
  for (let waited = 0; waited < STOP_GRACE_MS && groupAlive(pid); waited += 50) await delay(50);
  if (groupAlive(pid)) signalGroup(pid, 'SIGKILL');
}

/** The end of a log as the agent reads it: plain text, at most `TAIL_LINES` lines. */
export function logTail(file: string): string {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    // The read may start inside a character.
    let start = 0;
    while (start < 3 && (buffer[start]! & 0xc0) === 0x80) start++;
    const lines = terminalText(buffer.toString('utf8', start)).split('\n');
    if (lines.at(-1) === '') lines.pop();
    // A partial first line, unless the whole log is here or nothing else is.
    if (size > buffer.length && lines.slice(1).some(Boolean)) lines.shift();
    return lines.slice(-TAIL_LINES).join('\n');
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

const leftNote = (s: ProcessSnapshot) => `[It left processes running in the background as ${s.id} (process group ${s.pid}). You are not told when they end; ${STOP_TOOL} with this id stops them.]`;

/** What the agent reads when a process ended. */
function resultText(p: Proc, left: ProcessSnapshot | null): string {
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
    ...(left ? [leftNote(left)] : []),
    '</background_result>',
  ].join('\n');
}

/** @param left What the command left running, now listed on its own. */
function settle(p: Proc, outcome: { exitCode: number | null } | { error: unknown }, left: ProcessSnapshot | null): void {
  const s = p.snapshot;
  if ('error' in outcome && !s.stoppedBy) {
    const text = errorMessage(outcome.error);
    if (text.startsWith('timeout:')) s.stoppedBy = 'timeout';
  }
  s.exitCode = 'exitCode' in outcome ? outcome.exitCode : null;
  if (p.fd !== null) closeSync(p.fd);
  p.fd = null;
  end(p, s.stoppedBy ? 'stopped' : 'exited');
  if (!p.tell || s.stoppedBy === 'agent' || s.stoppedBy === 'quit') return;
  p.tell({ customType: RESULT_MESSAGE, content: resultText(p, left), display: true, details: { id: s.id, status: s.status, exitCode: s.exitCode, stoppedBy: s.stoppedBy, command: firstLine(s.command) } }, s.stoppedBy !== 'user' || (p.moved && s.subagent !== null));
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
      await endGroup(s.pid);
    }
    end(p, 'stopped');
    return;
  }
  if (POSIX && s.pid !== null) {
    signalGroup(s.pid, 'SIGTERM');
    const ended = await Promise.race([p.ended.then(() => true), delay(STOP_GRACE_MS, false, { ref: false })]);
    if (ended) return;
  }
  p.abort?.abort();
  await p.ended;
}

function pollLeft(): void {
  const st = state();
  for (const p of running()) {
    if (p.snapshot.kind === 'left' && (p.snapshot.pid === null || !groupAlive(p.snapshot.pid))) end(p, 'gone');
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
  const p: Proc = { snapshot: snapshotOf(newId(), command, 'left', toolCallId, subagent, null, pid), abort: null, fd: null, written: 0, tell: null, ended: Promise.resolve(), moved: false };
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

interface GoneNote { customType: string; content: string; display: false; details: { ids: string[] } }

interface Options {
  /** The subagent this instance belongs to; null for the session's own. */
  subagent: string | null;
  /** The top-level session, whose data folder holds the logs. */
  rootId(ctx: ExtensionContext): string;
}

const BACKGROUND_PARAM = 'Return at once; it runs on, after a codemode script too: for servers, long builds or tests. Its last output comes as a message when it ends. No & or nohup.';
/** Seconds a foreground command gets when the call names no `timeout`. */
const DEFAULT_TIMEOUT = 300;
/** The same in a script: longer, since the steps after the command are lost. */
const DEFAULT_SCRIPT_TIMEOUT = 600;
const TIMEOUT_PARAM = `Seconds to wait; estimate it per command (default ${DEFAULT_TIMEOUT}). A longer one goes on in the background; in a codemode script (default ${DEFAULT_SCRIPT_TIMEOUT}) its call then fails too.`;
/** What the model does about a command that runs on. */
const RUNS_ON = 'Never wait for it with sleep or by reading the log. Do other work now if there is any, then end your reply and say what is still running: once it ends, a message with its last output comes and you go on from there.';
/** The same in a subagent, for a command moved at its timeout: its run goes on until that ends. */
const SUBAGENT_MOVED = `${RUNS_ON} Your caller gets only your last reply, after the command ended: if it never ends by itself, stop it.`;
/** In a subagent, for one started in the background: such a one, a server say, does not keep its run going. */
const SUBAGENT_BACKGROUND = 'No message about it comes after your final reply: if you need its result, wait for it before you reply, checking the log with a sleep between.';
/** pi's own bound of `timeout` (a Node timer's). */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** A timeout pi would accept, in ms; for any other value pi's tool reports the error. */
function timeoutMs(timeout: unknown): number | null {
  if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > MAX_TIMEOUT_MS) return null;
  return timeout * 1000;
}

/**
 * What a call's `timeout` comes to: the seconds pi's tool gets, and after how many ms the command
 * moves to the background (null: it starts there, or pi's tool refuses the timeout).
 */
export function bashLimit(call: { timeout?: number | undefined; background: boolean; inScript: boolean }): { timeout: number | undefined; moveAt: number | null } {
  if (call.background) return { timeout: call.timeout, moveAt: null };
  const timeout = call.timeout ?? (call.inScript ? DEFAULT_SCRIPT_TIMEOUT : DEFAULT_TIMEOUT);
  return { timeout, moveAt: timeoutMs(timeout) };
}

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

    const scriptCalls = new Set<string>();
    pi.on('tool_call', (event) => {
      if (event.toolName === 'bash' && event.parentToolCallId !== undefined) scriptCalls.add(event.toolCallId);
    });

    // Typed loosely: its details and structured result add to pi's.
    pi.registerTool({
      ...base,
      parameters: { ...params, properties: { ...params.properties, timeout: { type: 'number', description: TIMEOUT_PARAM }, background: { type: 'boolean', description: BACKGROUND_PARAM } } } as never,
      // A background call reports its id instead of an exit code.
      ...(outputSchema ? { outputSchema: { ...outputSchema, required: outputSchema.required?.filter((k) => k !== 'exit_code'), properties: { ...outputSchema.properties, background_id: { type: 'string', description: 'Set while the command runs in the background.' } } } as never } : {}),
      async execute(toolCallId: string, raw: unknown, signal: AbortSignal | undefined, onUpdate: BashArgs[3], ctx: BashArgs[4]) {
        const { command, timeout: asked, background = false } = raw as { command: string; timeout?: number; background?: boolean };
        const inScript = scriptCalls.delete(toolCallId);
        const { timeout, moveAt } = bashLimit({ timeout: asked, background, inScript });
        const settings = pi.getSettings();
        const local = createLocalBashOperations(settings.shellPath ? { shellPath: settings.shellPath } : undefined);
        // pi reads `shellPath` only from its operations, which these are.
        const shell = settings.shellCommandPrefix ? { commandPrefix: settings.shellCommandPrefix } : {};
        const st = state();
        const slot: { child?: ChildProcess } = {};
        const args = { command, ...(timeout !== undefined ? { timeout } : {}) };

        /** Lists what the command left running in its process group. */
        const adoptLeft = async (): Promise<ProcessSnapshot | null> => {
          const pid = await leftRunning(slot.child);
          if (pid === null) return null;
          const s = adopt(command, pid, toolCallId, options.subagent);
          try {
            recordBackground(pi, { id: s.id, command: firstLine(command), pid });
          } catch {
            // A background command can end after its session was replaced or its subagent's run ended; the list still has it.
          }
          return s;
        };
        const withLeft = async (result: BashResult): Promise<BashResult> => {
          const s = await adoptLeft();
          return s ? { ...appendText(result, leftNote(s), false), details: withProcess(result.details, s) } : result;
        };
        /** pi's tool throws for a command that failed; what it left running is told all the same. */
        const orLeft = async (run: Promise<BashResult>): Promise<BashResult> => {
          try {
            return await run;
          } catch (error) {
            const s = signal?.aborted ? null : await adoptLeft();
            throw s ? new Error(`${errorMessage(error)}\n\n${leftNote(s)}`, { cause: error }) : error;
          }
        };

        if (!background && moveAt === null) {
          const operations: BashOperations = { exec: (c, cwd, o) => st.spawns.run(slot, () => local.exec(c, cwd, o)) };
          return withLeft(await orLeft(createBashToolDefinition(ctx.cwd, { ...shell, operations }).execute(toolCallId, args, signal, onUpdate, ctx) as Promise<BashResult>));
        }

        if (background && running().length >= MAX_RUNNING) throw new Error(`${MAX_RUNNING} background commands are already running. Wait until one ends, or stop one you no longer need with ${STOP_TOOL}.`);
        const id = newId();
        const log = processLogFile(sessionsDirFromEnv(), options.rootId(ctx), id);
        let started: Proc | null = null;
        const operations: BashOperations = {
          exec: async (c, cwd, o) => {
            const openLog = () => {
              mkdirSync(path.dirname(log), { recursive: true });
              return openSync(log, 'a', 0o600);
            };
            let done!: () => void;
            const p: Proc = {
              snapshot: snapshotOf(id, command, 'bash', toolCallId, options.subagent, log, null),
              abort: new AbortController(),
              fd: background ? openLog() : null,
              written: 0,
              tell,
              ended: new Promise((resolve) => { done = resolve; }),
              moved: false,
            };
            // Most foreground commands end before their timeout: their output goes to a log only once they moved.
            let pending: Buffer[] | null = background ? null : [];
            let pendingBytes = 0;
            // A foreground command is listed only once it moved to the background.
            if (background) {
              st.procs.set(id, p);
              publish();
            }
            let early = true;
            let endedEarly = false;
            const run = st.spawns.run(slot, () => local.exec(c, cwd, {
              onData: (data) => {
                if (pending) {
                  pending.push(data);
                  pendingBytes += data.length;
                  while (pendingBytes > PENDING_BYTES && pending.length > 1) pendingBytes -= pending.shift()!.length;
                } else write(p, data);
                if (early) o.onData(data);
              },
              signal: p.abort!.signal,
              // A foreground command's timeout moves it to the background instead of ending it.
              ...(background && o.timeout !== undefined ? { timeout: o.timeout } : {}),
              ...(o.env ? { env: o.env } : {}),
            }));
            const outcome = run.then((r) => ({ exitCode: r.exitCode }), (error: unknown) => ({ error }));
            void outcome.then(async (r) => {
              endedEarly = early;
              // A foreground command that ended before its timeout is an ordinary one: nothing to settle.
              if (!early || background) {
                // Before the call's own wait sees it: the call then returns the result itself, and what was left running.
                if (early) p.tell = null;
                const pid = POSIX ? slot.child?.pid : undefined;
                // The shell may end before its children do: a stopped command is over once its whole group is.
                if (p.snapshot.stoppedBy && pid !== undefined) await endGroup(pid);
                settle(p, r, endedEarly || p.snapshot.stoppedBy ? null : await adoptLeft());
              }
              done();
            });
            let first: Awaited<typeof outcome> | null;
            if (background) {
              // The user stopping the turn leaves the command running: the call returns as for a slow one.
              const aborted = new Promise<null>((resolve) => signal?.addEventListener('abort', () => resolve(null), { once: true }));
              first = await Promise.race([outcome, delay(EARLY_MS, null, { ref: false }), aborted]);
            } else {
              // Until it moved, stopping the turn ends it, as it does any foreground command.
              const abort = () => p.abort!.abort();
              signal?.addEventListener('abort', abort, { once: true });
              if (signal?.aborted) abort();
              // With no room in the background it stays in the foreground until there is some: ending it would lose its work.
              for (let wait = moveAt!; ; wait = ROOM_POLL_MS) {
                const timer = new AbortController();
                first = await Promise.race([outcome, delay(wait, null, { ref: false, signal: timer.signal })]);
                timer.abort();
                if (first || running().length < MAX_RUNNING) break;
              }
              signal?.removeEventListener('abort', abort);
            }
            early = false;
            // It may have ended between the wait's end and this.
            if (!first && endedEarly) first = await outcome;
            p.snapshot.pid = POSIX ? (slot.child?.pid ?? null) : null;
            if (first) {
              if ('error' in first) throw first.error;
              return first;
            }
            if (!background) {
              p.moved = true;
              p.fd = openLog();
              for (const chunk of pending!) write(p, chunk);
              pending = null;
              st.procs.set(id, p);
            }
            started = p;
            publish();
            return { exitCode: 0 };
          },
        };
        const result = await orLeft(createBashToolDefinition(ctx.cwd, { ...shell, operations }).execute(toolCallId, args, undefined, onUpdate, ctx) as Promise<BashResult>);
        const p = started as Proc | null;
        if (!p) return withLeft(result);
        const s = p.snapshot;
        recordBackground(pi, { id: s.id, command: firstLine(command), ...(slot.child?.pid !== undefined ? { pid: slot.child.pid } : {}) });
        const runsOn = !options.subagent ? RUNS_ON : background ? SUBAGENT_BACKGROUND : SUBAGENT_MOVED;
        const where = `${s.id}${s.pid !== null ? ` (process group ${s.pid})` : ''}; its output goes to ${log}`;
        const note = `${background ? `Still running in the background as ${where}` : `Still running at its ${timeout} s timeout, so it goes on in the background as ${where}`}. ${runsOn} ${STOP_TOOL} with this id stops it.`;
        if (inScript && !background) {
          const soFar = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('').trim();
          throw new Error(`The command did not fail, do not start it again: still running at its ${timeout} s timeout, it goes on in the background as ${where}. ${runsOn} ${STOP_TOOL} with this id stops it.\nOutput so far:\n${soFar.slice(-SCRIPT_TAIL_CHARS)}`);
        }
        const structured = isRecord(result.structuredContent) ? result.structuredContent : {};
        const { exit_code: _running, ...rest } = structured;
        return { ...appendText(result, note, true), details: withProcess(result.details, s), structuredContent: { ...rest, full_output_path: log, background_id: s.id } };
      },
    } as unknown as typeof base);

    registerStopTool(pi);
    setBackgroundKind({
      prefix: 'bg-',
      async stop(id) {
        const p = state().procs.get(id);
        if (!p || p.snapshot.status !== 'running') return null;
        await stop(p, 'agent');
        return { text: `Stopped ${id}.` };
      },
      running: () => running().map((r) => label(r.snapshot.id, r.snapshot.command)),
    });

    let checked = false;
    pi.on('before_agent_start', (_event, ctx) => {
      if (checked) return undefined;
      checked = true;
      const note = goneNote(ctx, options.subagent);
      return note ? { message: note } : undefined;
    });

    if (options.subagent) return;

    pi.on('session_start', (_event, ctx) => {
      const st = state();
      st.publish = (processes) => ctx.ui.notify(eventMessage(PROCESSES_CHANNEL, processes), 'info');
      if (st.procs.size > 0) publish();
    });

    pi.on('session_shutdown', async (event) => {
      const st = state();
      st.publish = null;
      if (event.reason !== 'quit') return;
      // Waited for, with a cap: on Windows pi's exit would end the shells before taskkill finds their children.
      const all = running();
      if (all.length > 0) await Promise.race([Promise.all(all.map((p) => stop(p, 'quit'))), delay(2 * STOP_GRACE_MS, undefined, { ref: false })]);
    });

    const reply = (ctx: ExtensionContext, nonce: string, value: StopReply) => ctx.ui.notify(replyMessage(nonce, value), 'info');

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
 * Processes the session's transcript started that it was not told the end of and that this pi process
 * does not run: those of an earlier pi process, and in a subagent, which has a new session for each
 * run, also those that ended between two runs.
 */
function goneNote(ctx: ExtensionContext, subagent: string | null): GoneNote | null {
  const started = new Map<string, { command: string; pid: number | null }>();
  const ended = new Set<string>();
  for (const entry of ctx.sessionManager.getBranch()) {
    const record = backgroundRecord(entry);
    if (record?.stopped) ended.add(record.id);
    else if (record?.command !== undefined) started.set(record.id, { command: record.command, pid: record.pid ?? null });
    else if (entry.type === 'message' && entry.message.role === 'toolResult') {
      // Sessions of earlier versions have no record: their tool results tell the same.
      const p = isRecord(entry.message.details) ? entry.message.details['process'] : undefined;
      if (isRecord(p) && typeof p['id'] === 'string' && !started.has(p['id'])) started.set(p['id'], { command: String(p['command'] ?? ''), pid: null });
      const stopped = isStopTool(entry.message.toolName) && isRecord(entry.message.details) ? entry.message.details['id'] : undefined;
      if (typeof stopped === 'string') ended.add(stopped);
    } else if (entry.type === 'custom_message' && (entry.customType === RESULT_MESSAGE || entry.customType === GONE_MESSAGE) && isRecord(entry.details)) {
      const ids = entry.details['ids'] ?? [entry.details['id']];
      if (Array.isArray(ids)) for (const id of ids) if (typeof id === 'string') ended.add(id);
    }
  }
  const procs = state().procs;
  // One that is being stopped tells the run before, which is over.
  const runs = (id: string) => { const s = procs.get(id)?.snapshot; return s?.status === 'running' && !s.stoppedBy; };
  const lost = [...started].filter(([id]) => !ended.has(id) && (subagent ? !runs(id) : !procs.has(id)));
  if (lost.length === 0) return null;
  // After a crash nobody ended them. The id may by now be another process's, so none is stopped here.
  const left = lost.filter(([id, { pid }]) => !procs.has(id) && (pid === null || alive(POSIX ? -pid : pid)));
  const gone = lost.filter((l) => !left.includes(l));
  const goneNames = gone.map(([id, { command }]) => label(id, command)).join(', ');
  const leftNames = left.map(([id, { command, pid }]) => `${label(id, command)}${pid === null ? '' : ` (process ${POSIX ? 'group ' : ''}${pid})`}`).join(', ');
  const content = [
    AUTO_NOTE,
    ...(gone.length > 0 ? [`These background commands are no longer running (${subagent ? 'they ended or were stopped' : 'the app closed or the session stopped'} since): ${goneNames}. Start them again if you still need them.`] : []),
    ...(left.length > 0 ? [`The app lost track of these background commands when it closed, and they may still be running: ${leftNames}. Check that before you start one again or rely on it. ${STOP_TOOL} no longer reaches them.`] : []),
  ].join(' ');
  return { customType: GONE_MESSAGE, content, display: false, details: { ids: lost.map(([id]) => id) } };
}

/** The session's own instance. */
export default createProcesses({ subagent: null, rootId: (ctx) => ctx.sessionManager.getSessionId() });
