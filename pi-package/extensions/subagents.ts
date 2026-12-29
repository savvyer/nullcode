/**
 * The tools `subagent` and `subagent_send`, and the subagents' part of `background_stop` (background.ts). A subagent is a pi `AgentSession` created in this pi process (pi's SDK
 * `createAgentSession`) with a fresh context: it sees only the prompt it was given, and only its
 * final reply goes back. Protocol with the main process: src/shared/subagents.ts.
 *
 * - Everything a subagent works with comes from the call: model, effort, tools, context files,
 *   skills, extra system prompt, turn limit. Unset values are the caller's (its model, effort and
 *   active tools). No agent types are built in; skills or the session decide how to call it.
 * - Background calls (the default) return the id at once; the final reply reaches the caller later
 *   as a `nc-subagent-result` custom message that starts a turn when the caller is idle
 *   (`pi.sendMessage`, `triggerTurn`). The caller can write to a running subagent (it is steered
 *   into the running turn) or to a finished or stopped one (a new run with the whole history).
 * - A subagent is a session file like any other, named by the subagent's id (pi's session id) in
 *   `subagents/` of the top-level session's data folder (src/shared/session-data.ts). Its call
 *   options are stored in it (a `nc-subagent` custom entry), its pi session is freed when a run
 *   ends, and writing to it later, after a restart too, finds the file (`SessionManager.findById`)
 *   and opens it with the same options. A new pi process finds the subagents of its session again
 *   from their files (`restore`), and with the next message its model gets what it was not told: a
 *   reply, or that a run was cut off. None is continued by itself.
 * - The two tools are reached from codemode scripts (src/shared/tool-namespaces.ts), in subagents too;
 *   `background_stop` is declared wherever `bash` is or subagents can be started.
 * - Nesting: a subagent at depth d gets these tools only while d < the depth setting
 *   (`NULLCODE_SUBAGENT_DEPTH`), so at the limit it has no way to start one.
 * - Keys: pi keeps them in memory only (runtime-env). Each subagent loads runtime-env, which
 *   registers them again from the process-wide stash, checkpoints, which records its edits,
 *   tasks, on the task list of the top-level session, processes, whose background commands it
 *   hears of while its run lasts, web, whose tools exist only while the
 *   Agent setting `webTools` is on, and prompt.
 * - A subagent trusts the project exactly when its caller does (`ctx.isProjectTrusted()`);
 *   `SettingsManager.create` would otherwise trust it.
 * - `worktree: true` runs it in its own git worktree (src/main/worktrees.ts), made from the
 *   caller's last commit on a new `nullcode/` branch; the caller merges that branch. The worktree
 *   belongs to the top-level session and is removed with it.
 */
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionFactory, InlineExtension } from '@earendil-works/pi-coding-agent';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ActivityTracker } from '../../src/shared/activity.ts';
import { isSubagentFile, samePath } from '../../src/main/fs-util.ts';
import { LLAMA_CPP, modelRef, parseModelRef } from '../../src/shared/api.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { subagentsDir } from '../../src/main/session-paths.ts';
import { requireEnv, sessionsDirFromEnv, worktreesDirFromEnv } from './env.ts';
import { gitInfo, newWorktreeName, WorktreeStore } from '../../src/main/worktrees.ts';
import { canWorktree } from '../../src/shared/worktrees.ts';
import { CODEMODE_TOOL, NAMESPACES } from '../../src/shared/tool-namespaces.ts';
import { isMcpTool } from '../../src/shared/mcp.ts';
import { isStopTool, STOP_TOOL } from '../../src/shared/processes.ts';
import { messageText, THINKING_LEVELS, type PiEvent, type ThinkingLevel, type Usage } from '../../src/shared/pi-types.ts';
import {
  depthFromEnv,
  LIST_COMMAND,
  MAX_RESULT_CHARS,
  MAX_RUNNING_SUBAGENTS,
  RESULT_MESSAGE,
  SEND_COMMAND,
  STOP_COMMAND,
  SUBAGENT_CHANNEL,
  SUBAGENT_DEPTH_ENV,
  SUBAGENT_ID,
  SUBAGENT_SEND_TOOL,
  SUBAGENT_TOOL,
  SUBAGENT_TOOLS,
  type ActionReply,
  type ListReply,
  type SubagentErrorReply,
  type SubagentSnapshot,
} from '../../src/shared/subagents.ts';
import { createCheckpoints } from './checkpoints.ts';
import { recordBackground, setBackgroundKind } from './background.ts';
import { createProcesses, movedBy, runningOf, stopMoved } from './processes.ts';
import { createProgress } from './progress.ts';
import { createPrompt } from './prompt.ts';
import repeats from './repeats.ts';
import { resultStart, savedRun, startedSubagents, untold, untoldWithoutFile, type SavedRun } from './saved-subagents.ts';
import scriptErrors from './script-errors.ts';
import runtimeEnv from './runtime-env.ts';
import { createTasksExtension } from './tasks.ts';
import { appClosed, createUserStop } from './user-stop.ts';
import web from './web.ts';
import { tellSession, type WakeMessage } from './wake.ts';

/** Snapshots of a running subagent are sent at most this often; status changes go out at once. */
const SNAPSHOT_INTERVAL_MS = 150;
/** How often a run that waits for its commands looks whether they ended. */
const COMMANDS_POLL_MS = 200;
/** Custom entry in a subagent's session file with its call options. */
const CONFIG_ENTRY = 'nc-subagent';

type ChildSession = Awaited<ReturnType<typeof createAgentSession>>['session'];

/** What a subagent was started with; stored in its file, so it can be continued later. */
interface ChildConfig {
  depth: number;
  parentId: string | null;
  toolCallId: string;
  description: string;
  /** `provider/id`, or null for pi's default. */
  model: string | null;
  thinking: ThinkingLevel;
  tools: string[];
  contextFiles: boolean;
  skills: boolean;
  systemPrompt: string | null;
  maxTurns: number | null;
  /** Where it works in its own git worktree (`worktree: true`); absent in files of older versions. */
  worktree?: string | null;
}

/** Where a subagent runs: what its caller's context provides. */
interface ChildEnv {
  cwd: string;
  trusted: boolean;
  registry: ExtensionContext['modelRegistry'];
  /** The top-level session of the caller's tree, whose task list the subagent shares. */
  rootId: string;
}

interface Child {
  snapshot: SubagentSnapshot;
  config: ChildConfig;
  env: ChildEnv;
  /** The live pi session while it runs; null between runs. */
  session: ChildSession | null;
  /** Its file, already read while finding it, for the next session to start from. */
  loaded: SessionManager | null;
  opening: Promise<ChildSession> | null;
  unsubscribe: (() => void) | null;
  tracker: ActivityTracker;
  /** Assistant turns of the current run (for `maxTurns`). */
  runTurns: number;
  /** Final reply of the last run, clipped. */
  lastText: string;
  timer: ReturnType<typeof setTimeout> | null;
  /** Ends the wait of a run for its commands (`commandsDone`). */
  waiting: AbortController | null;
  /** Who stopped the last run; null also for one that ended with its pi. */
  stoppedBy: 'user' | 'agent' | null;
  /** Its caller has yet to hear how its last run ended: it did not run then, or its pi was gone. */
  untold: boolean;
}

/**
 * Process-wide state: one pi process runs one top-level session and every subagent below it, and
 * nested instances of this extension are created by this module, so they share it.
 */
const children = new Map<string, Child>();
/** Results for the next run of a caller that `Child.untold` cannot keep: the subagent has no file any more, or runs again. */
let held: Array<{ parentId: string | null; result: WakeMessage }> = [];
/** Subagent calls past the limit check that have not registered their child yet (sibling calls run in parallel). */
let starting = 0;
/** Counts `session_shutdown`s: a subagent created across one is not kept. */
let shutdowns = 0;
/** The depth setting, read by the session's own instance. */
let maxDepth = 0;
/** The top-level session, whose tools a subagent chooses from. */
let topPi: ExtensionAPI | null = null;
/** Notify function of the top-level session (subagent sessions have no UI). */
let publishNotify: ((message: string) => void) | null = null;

function running(): number {
  let n = starting;
  for (const c of children.values()) if (c.snapshot.status === 'running') n++;
  return n;
}

function envOf(ctx: ExtensionContext, rootId: string): ChildEnv {
  return { cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), registry: ctx.modelRegistry, rootId };
}

/** Sends a snapshot now, or within `SNAPSHOT_INTERVAL_MS` when `now` is false. */
function publish(child: Child, now = false): void {
  if (!now) {
    child.timer ??= setTimeout(() => publish(child, true), SNAPSHOT_INTERVAL_MS);
    return;
  }
  if (child.timer) clearTimeout(child.timer);
  child.timer = null;
  publishNotify?.(eventMessage(SUBAGENT_CHANNEL, child.snapshot));
}

function lastAssistantText(messages: readonly unknown[]): string {
  const last = messages.findLast((m) => (m as { role: string }).role === 'assistant') as { content?: unknown } | undefined;
  const text = messageText(last?.content);
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n\n[truncated: the full reply is in the subagent's session file]`;
}

function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: 'text', text }], details };
}

/** What the caller's model reads back about a run. */
function resultText(child: Child): string {
  const s = child.snapshot;
  const head = `${resultStart(s.id)} status="${s.status}"${s.partial ? ' partial="true"' : ''}>`;
  const stopped = child.stoppedBy === 'user' ? 'The user stopped it before it finished.'
    : child.stoppedBy === 'agent' ? 'Stopped before it finished.'
      : `Interrupted before it finished: the app closed or its process ended. ${SUBAGENT_SEND_TOOL} with this id continues it.`;
  const body = s.status === 'error' ? `Error: ${s.error ?? 'unknown'}` : s.status === 'stopped' ? stopped : child.lastText;
  const branch = branchOf(child.config);
  const where = branch ? `\n[Its commits are on the branch ${branch}: merge it to use them.]` : '';
  const commands = runningOf(s.id);
  const still = commands.length > 0 ? `\n[It left commands running in the background: ${commands.join(', ')}. You are not told when they end; ${STOP_TOOL} with the id stops one.]` : '';
  return `${head}\n${body}${where}${still}\n</subagent_result>`;
}

const message = (id: string, status: SubagentSnapshot['status'], content: string): WakeMessage => ({ customType: RESULT_MESSAGE, content, display: true, details: { id, status } });
const resultMessage = (child: Child): WakeMessage => message(child.snapshot.id, child.snapshot.status, resultText(child));
/** For a subagent whose file is gone. */
const lostMessage = (id: string): WakeMessage => message(id, 'stopped', `${resultStart(id)} status="stopped">\nIt no longer runs, and its transcript is gone, so how it ended is not known and it cannot be continued. Start a new one if you still need its result.\n</subagent_result>`);

function addUsage(s: SubagentSnapshot, usage: Usage | undefined): void {
  if (!usage) return;
  s.usage.input += usage.input;
  s.usage.output += usage.output;
  s.usage.cacheRead += usage.cacheRead;
  s.usage.cacheWrite += usage.cacheWrite;
  s.usage.cost += usage.cost.total;
}

function newChild(id: string, config: ChildConfig, env: ChildEnv, init: Pick<SubagentSnapshot, 'file' | 'status' | 'background' | 'startedAt'>): Child {
  const snapshot: SubagentSnapshot = {
    id,
    parentId: config.parentId,
    toolCallId: config.toolCallId,
    depth: config.depth,
    description: config.description,
    model: config.model,
    thinking: config.thinking,
    partial: false,
    turns: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    activity: null,
    queued: [],
    endedAt: null,
    error: null,
    runStartedAt: init.startedAt,
    ...init,
  };
  return { snapshot, config, env, session: null, loaded: null, opening: null, unsubscribe: null, tracker: new ActivityTracker(), runTurns: 0, lastText: '', timer: null, waiting: null, stoppedBy: null, untold: false };
}

/** pi's SDK events carry the message so far instead of the fields its RPC mode adds (`PiEvent`). */
interface SdkEvent { type: string; assistantMessageEvent?: { type: string; contentIndex: number; partial?: { content: unknown[] } } }

function trackActivity(child: Child, event: SdkEvent): void {
  const update = event.type === 'message_update' ? event.assistantMessageEvent : undefined;
  if (update?.type.startsWith('toolcall_')) {
    // Every piece, not only the start: some providers name the tool later, and the arguments grow.
    const call = update.partial?.content[update.contentIndex] as { name?: string; arguments?: unknown } | undefined;
    if (call && child.tracker.calling(call.name ?? '', call.arguments, Date.now())) showActivity(child);
  } else if (child.tracker.apply(event as unknown as PiEvent, Date.now())) showActivity(child);
}

function showActivity(child: Child): void {
  child.snapshot.activity = child.tracker.value;
  publish(child);
}

function onChildEvent(child: Child, event: { type: string; [key: string]: unknown }): void {
  const s = child.snapshot;
  // The abort of a stopped run still sends events.
  if (s.status === 'running') trackActivity(child, event as unknown as SdkEvent);
  switch (event.type) {
    case 'message_end': {
      const m = event['message'] as { role: string; stopReason?: string; usage?: Usage };
      if (m.role !== 'assistant') break;
      s.turns++;
      child.runTurns++;
      addUsage(s, m.usage);
      // Only a turn that asked for tools leads to another one; a final reply is not cut short.
      if (child.config.maxTurns !== null && child.runTurns >= child.config.maxTurns && m.stopReason === 'toolUse') {
        s.partial = true;
        void child.session?.abort();
      }
      publish(child);
      break;
    }
    case 'queue_update':
      s.queued = [...event['steering'] as string[], ...event['followUp'] as string[]];
      publish(child, true);
      break;
    default:
      break;
  }
}

/**
 * @param id The subagent's id (nested subagents name it as their parent).
 * @param sessionManager A new session in the subagents folder, or its file opened again.
 */
async function openSession(id: string, config: ChildConfig, env: ChildEnv, sessionManager: SessionManager): Promise<ChildSession> {
  const agentDir = requireEnv('PI_CODING_AGENT_DIR');
  let model;
  if (config.model) {
    const ref = parseModelRef(config.model);
    model = env.registry.find(ref.provider, ref.id);
    if (!model) throw new Error(`unknown model ${config.model}; use provider/id`);
  }
  const factories: InlineExtension[] = [
    { name: 'nullcode-runtime-env', factory: runtimeEnv },
    // pi's llama.cpp provider is built in, which a subagent does not load: it takes its caller's.
    { name: 'nullcode-llama', factory: (pi) => { const provider = env.registry.getProvider(LLAMA_CPP); if (provider) pi.registerProvider(provider); } },
    {
      name: 'nullcode-progress',
      factory: createProgress((progress) => {
        const child = children.get(id);
        if (child?.snapshot.status !== 'running') return;
        if (child.tracker.apply({ type: 'progress', progress }, Date.now())) showActivity(child);
      }),
    },
    { name: 'nullcode-checkpoints', factory: createCheckpoints(() => env.rootId) },
    { name: 'nullcode-repeats', factory: repeats },
    { name: 'nullcode-script-errors', factory: scriptErrors },
    { name: 'nullcode-user-stop', factory: createUserStop(() => children.get(id)?.stoppedBy === 'user') },
    { name: 'nullcode-tasks', factory: createTasksExtension({ listId: () => env.rootId, top: false }) },
    { name: 'nullcode-processes', factory: createProcesses({ subagent: id, rootId: () => env.rootId }) },
    { name: 'nullcode-subagents', factory: createSubagents({ depth: config.depth, parentId: id, dir: sessionManager.getSessionDir(), rootId: env.rootId }) },
    { name: 'nullcode-web', factory: web },
    { name: 'nullcode-prompt', factory: createPrompt(true) },
  ];
  if (config.tools.includes(CODEMODE_TOOL)) factories.push(createCodemodeExtension());
  const cwd = config.worktree ?? env.cwd;
  // `projectTrusted` defaults to true: without it a child loads `.pi/` resources of a project the user declined.
  const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: env.trusted });
  const branch = branchOf(config);
  const prompts = [CHILD_PROMPT, branch && `You work in your own git worktree, on the branch ${branch}. Commit your work there before your final reply; your caller merges it.`, config.systemPrompt].filter((p): p is string => !!p);
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    extensionFactories: factories,
    noSkills: !config.skills,
    noContextFiles: !config.contextFiles,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: prompts,
  });
  const generation = shutdowns;
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    ...(model ? { model } : {}),
    thinkingLevel: config.thinking,
    ...toolOptions(config.tools, config.depth),
    resourceLoader: loader,
    settingsManager,
    sessionManager,
  });
  if (shutdowns !== generation) {
    session.dispose();
    throw new Error('the session ended while the subagent was starting');
  }
  return session;
}

/**
 * pi's `tools` and `excludeTools` for a subagent that declares exactly `given`, and `background_stop`
 * when it has something to stop: `bash`, or subagents of its own (reached from codemode scripts).
 * With codemode among them its scripts also reach every `deferred` tool it registers (the subagent
 * tools only below the depth limit). A plain `tools` list is an allowlist, and pi declares every tool
 * on one whenever its registry changes (pi 1.11.0), so a deferred tool would be declared too.
 * `+name` entries with every other tool excluded give the same tools without that. The top-level session registers every tool
 * a subagent can have.
 */
function toolOptions(given: readonly string[], depth: number): { tools?: string[]; excludeTools: string[] } {
  if (!topPi) throw new Error('a subagent needs its top-level session');
  const all = topPi.getAllTools();
  // Files of earlier versions name the stop tools it replaced; it comes with what it stops instead.
  const named = given.filter((name) => !isStopTool(name));
  const stops = named.includes('bash') || (named.includes(CODEMODE_TOOL) && depth < maxDepth);
  const tools = stops ? [...named, STOP_TOOL] : named;
  const reached = tools.includes(CODEMODE_TOOL) ? all.filter((tool) => tool.exposure === 'deferred').map((tool) => tool.name) : [];
  const kept = new Set([...tools, ...reached]);
  const excludeTools = all.map((tool) => tool.name).filter((name) => !kept.has(name));
  // An empty list would be an allowlist of nothing; pi's default tools are excluded by name instead.
  return tools.length > 0 ? { tools: tools.map((name) => `+${name}`), excludeTools } : { excludeTools };
}

function attach(child: Child, session: ChildSession): ChildSession {
  child.session = session;
  child.unsubscribe = session.subscribe((event) => onChildEvent(child, event as unknown as { type: string }));
  return session;
}

/** Frees a subagent's pi session; its file and snapshot stay. */
function release(child: Child): void {
  child.unsubscribe?.();
  child.unsubscribe = null;
  child.session?.dispose();
  child.session = null;
}

function ensureSession(child: Child): Promise<ChildSession> {
  if (child.session) return Promise.resolve(child.session);
  if (child.opening) return child.opening;
  const file = child.snapshot.file;
  if (!file) return Promise.reject(new Error(`subagent ${child.snapshot.id} has no session file`));
  // Without the folder pi 1.11.0 puts the subagent's own subagents in the cwd's default session folder.
  const sessionManager = child.loaded ?? SessionManager.open(file, path.dirname(file));
  child.loaded = null;
  child.opening = openSession(child.snapshot.id, child.config, child.env, sessionManager)
    .then((session) => attach(child, session))
    .finally(() => { child.opening = null; });
  return child.opening;
}

function throwModelError(session: ChildSession): void {
  const last = session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
  if (last?.role === 'assistant' && last.stopReason === 'error') throw new Error(last.errorMessage ?? 'model error');
}

/**
 * Waits while a command that outlasted its timeout runs: the end of one starts another turn in the
 * session (processes.ts), so the caller gets one reply, with the result in it. A turn that failed
 * ends the wait: the caller hears of it at once.
 */
async function commandsDone(child: Child, session: ChildSession): Promise<void> {
  const s = child.snapshot;
  const waiting = child.waiting = new AbortController();
  try {
    while (!waiting.signal.aborted && s.status === 'running' && !s.partial) {
      if (!session.isStreaming) {
        throwModelError(session);
        if (!movedBy(s.id, s.runStartedAt)) break;
      }
      await delay(COMMANDS_POLL_MS, undefined, { signal: waiting.signal }).catch(() => {});
    }
  } finally {
    if (child.waiting === waiting) child.waiting = null;
  }
}

/**
 * Runs a subagent, settles its snapshot when the run ends and frees its session; a background
 * subagent then reports to its caller (a stopped one already did).
 */
function startRun(child: Child, text: string): Promise<void> {
  const s = child.snapshot;
  s.status = 'running';
  s.partial = false;
  s.error = null;
  s.endedAt = null;
  s.runStartedAt = Date.now();
  child.stoppedBy = null;
  child.untold = false;
  child.tracker.reset();
  s.activity = null;
  child.runTurns = 0;
  publish(child, true);
  const finish = () => {
    s.activity = null;
    s.queued = [];
    s.endedAt = Date.now();
    release(child);
    publish(child, true);
    if (s.status !== 'stopped' && s.background) void notifyOwner(child, true);
  };
  return (async () => {
    try {
      const session = await ensureSession(child);
      // Stopped while its session was opening: nothing to run.
      if (s.status !== 'running') return finish();
      await session.prompt(text);
      await commandsDone(child, session);
      child.lastText = lastAssistantText(session.messages);
      if (s.status === 'running') s.status = 'idle';
    } catch (error) {
      if (s.status === 'running') {
        s.status = 'error';
        s.error = errorMessage(error);
      }
    }
    finish();
  })();
}

/** A new run of a finished or stopped subagent; it reports back, since nobody waits on a tool call for it. */
function continueRun(child: Child, text: string): void {
  // The reply of the run before would be lost behind the new one's.
  if (child.untold && child.snapshot.status !== 'stopped') {
    const { parentId } = child.snapshot;
    if (parentId && children.get(parentId)?.snapshot.status !== 'running') held.push({ parentId, result: resultMessage(child) });
    else void notifyOwner(child, false);
  }
  child.snapshot.background = true;
  void startRun(child, text);
}

/**
 * Hands a background subagent's result to whoever started it: the session, or its parent
 * subagent, which is found again from its file if needed.
 * @param wake Start a turn when the caller is idle (a stopped subagent only leaves a note).
 */
async function notifyOwner(child: Child, wake: boolean): Promise<void> {
  const s = child.snapshot;
  const result = resultMessage(child);
  if (!s.parentId) return tellSession(result, wake);
  const parent = children.get(s.parentId) ?? (s.file ? loadChild(s.parentId, path.dirname(s.file), child.env) : null);
  if (!parent) return;
  if (parent.snapshot.status === 'running') {
    // A parent run that is still opening its file has its session a moment later.
    await (await ensureSession(parent)).sendCustomMessage(result, { deliverAs: 'followUp', triggerTurn: wake });
    return;
  }
  // A finished parent continues through `startRun`, so its run is tracked and its own reply goes
  // on up. A stopped parent stays stopped, and a note wakes nobody: its next run begins with them.
  if (wake && parent.snapshot.status !== 'stopped') continueRun(parent, resultText(child));
  else child.untold = true;
}

function markStopped(child: Child): void {
  const s = child.snapshot;
  s.status = 'stopped';
  s.activity = null;
  s.endedAt = Date.now();
  publish(child, true);
}

/** Stops a subagent's current run; it can be continued later. */
async function stopChild(child: Child, by: 'user' | 'agent' | null): Promise<void> {
  if (child.snapshot.status !== 'running') return;
  const run = child.snapshot.runStartedAt;
  child.stoppedBy = by;
  markStopped(child);
  child.waiting?.abort();
  // Before its run settles, whose result names the commands that go on.
  const commands = stopMoved(child.snapshot.id, by ?? 'quit');
  // Its own subagents report to it, so they stop with it. All at once: a command may take its time to end, and until its abort a turn goes on.
  const below = [...children.values()].filter((c) => c.snapshot.parentId === child.snapshot.id).map((c) => stopChild(c, by));
  await Promise.all([child.session?.abort(), commands, ...below]);
  // Continued meanwhile: the new run reports.
  if (child.snapshot.background && child.snapshot.runStartedAt === run) void notifyOwner(child, false);
}

function loadSaved(id: string, dir: string, env: ChildEnv, file?: string): { child: Child; run: SavedRun } | null {
  const found = file ?? SessionManager.findById(env.cwd, id, dir);
  if (!found || !existsSync(found) || !isSubagentFile(sessionsDirFromEnv(), found)) return null;
  let sessionManager: SessionManager;
  try {
    sessionManager = SessionManager.open(found, path.dirname(found));
  } catch {
    return null;
  }
  const stored = sessionManager.getEntries().find((e) => e.type === 'custom' && e.customType === CONFIG_ENTRY);
  const data = stored?.type === 'custom' && isRecord(stored.data) ? stored.data : null;
  if (!data || sessionManager.getSessionId() !== id) return null;
  const header = sessionManager.getHeader();
  const child = newChild(id, data as unknown as ChildConfig, env, { file: found, status: 'stopped', background: true, startedAt: Date.parse(header?.timestamp ?? '') || Date.now() });
  const messages = sessionManager.buildSessionContext().messages;
  for (const m of messages) {
    if (m.role !== 'assistant') continue;
    child.snapshot.turns++;
    addUsage(child.snapshot, m.usage as Usage);
  }
  child.lastText = lastAssistantText(messages);
  const run = savedRun(sessionManager.getEntries(), child.config.maxTurns ?? null);
  Object.assign(child.snapshot, { status: run.status, partial: run.partial, error: run.error });
  child.loaded = sessionManager;
  children.set(id, child);
  return { child, run };
}

const loadChild = (...args: Parameters<typeof loadSaved>): Child | null => loadSaved(...args)?.child ?? null;

/**
 * Finds a subagent the caller started: in memory, or from its file, by id in the caller's
 * subagents folder or (in a fork or clone, whose folder is new) through its `subagent` tool result.
 */
function findChild(id: string, ctx: ExtensionContext, dir: string, rootId: string): Child | null {
  const known = children.get(id);
  if (known) return known;
  const env = envOf(ctx, rootId);
  return loadChild(id, dir, env) ?? loadChild(id, dir, env, startedSubagents(ctx.sessionManager.getEntries()).get(id));
}

/**
 * Finds again the subagents a transcript started, and theirs, and marks those whose caller was not
 * told how they ended.
 * @returns When the last untold one wrote its last message, ms since epoch; 0 when all were told.
 */
function restore(entries: ReturnType<SessionManager['getEntries']>, parentId: string | null, dir: string, env: ChildEnv): number {
  let untoldAt = 0;
  for (const [id, file] of startedSubagents(entries)) {
    if (children.has(id)) continue;
    // The record's file first: a search reads the head of every file in the folder.
    const found = (file ? loadSaved(id, dir, env, file) : null) ?? (file && samePath(path.dirname(file), dir) ? null : loadSaved(id, dir, env));
    if (!found) {
      if (untoldWithoutFile(entries, id)) held.push({ parentId, result: lostMessage(id) });
      continue;
    }
    const { child, run } = found;
    const own = child.loaded!.getEntries();
    // Read again when it is continued: a session may have many.
    child.loaded = null;
    const folder = path.dirname(child.snapshot.file!);
    const below = restore(own, id, folder, env);
    if (below > 0) {
      // It was to go on with the reply of its own subagent.
      if (child.snapshot.status === 'idle') child.snapshot.status = 'stopped';
      run.lastAt = Math.max(run.lastAt, below);
    }
    child.untold = untold(entries, id, child.config.toolCallId, run, samePath(folder, dir));
    if (child.untold) untoldAt = Math.max(untoldAt, run.lastAt);
  }
  return untoldAt;
}

/** Writes to a subagent: into its running turn, or as a new run of a finished or stopped one. */
async function sendTo(id: string, message: string, ctx: ExtensionContext, dir: string, rootId: string): Promise<{ ok: true; how: 'steered' | 'resumed'; child: Child } | SubagentErrorReply> {
  const child = findChild(id, ctx, dir, rootId);
  if (!child) return { ok: false, code: 'not-found', message: `no subagent ${id}` };
  if (child.snapshot.status === 'running') {
    // A run that is still opening its file has its session a moment later.
    const session = await ensureSession(child);
    // While the run waits for a command there may be no turn to steer: `prompt` starts one or joins it.
    if (child.waiting) void session.prompt(message, { streamingBehavior: 'steer' }).catch(() => {});
    else await session.steer(message);
    return { ok: true, how: 'steered', child };
  }
  if (running() >= MAX_RUNNING_SUBAGENTS) return { ok: false, code: 'limit', message: `${MAX_RUNNING_SUBAGENTS} subagents are already running` };
  continueRun(child, message);
  return { ok: true, how: 'resumed', child };
}

/*
 * Model-facing text. It follows what the delegation prompts of OpenCode (tool/task.txt), Codex
 * (multi_agents_spec.rs), Gemini CLI (prompts/snippets.ts), oh-my-pi (prompts/tools/task.md) and
 * tintinweb/pi-subagents agree on: brief a child that has no context, say what it must return,
 * keep known lookups and the step you are blocked on to yourself, start independent work together,
 * do not poll or duplicate, pass new information to the running child, summarize the reply for
 * the user. pi appends guidelines flat to the system prompt's rules, so each names its tool.
 */

/** Rules added to the system prompt while `subagent` is active. */
const SPAWN_GUIDELINES = [
  'Use subagent for self-contained work that would otherwise fill your context: broad searches across the codebase, reading many files to answer one question, commands with long output, an independent review, or independent parts of a task that can run in parallel.',
  'Do not use subagent for a known file path, a specific symbol, or anything a few of your own tool calls settle; use the tools directly. Do not hand subagent the step your next action depends on, or the overall plan: decide those yourself.',
  'A subagent does not see this conversation. Write the subagent prompt as a complete brief: the goal and why it matters, what is already known or ruled out, file paths, constraints, whether it may edit files or should only research, how to check its work, and exactly what its final reply must contain.',
  'Start independent subagents together, in one codemode script with Promise.allSettled. Give subagents that edit files separate files, and tell each that others may be changing the project at the same time.',
  'subagent runs in the background by default: its final reply arrives later as a message. Do not poll, wait for it, guess its result, or redo its work; continue with work that does not overlap, or tell the user what is running and end your reply. Pass background: false only when your very next step needs the result.',
  'When the user adds information or changes the task of a subagent you started, pass it with subagent_send instead of starting a new subagent; a new one starts with no memory.',
  'The user does not see a subagent\'s reply: tell them what matters in it. The reply says what the subagent meant to do; check the files it changed before reporting work as done.',
  'Leave the subagent model and thinking options unset unless the user or a skill asks for them.',
];

/** The store of `<userData>/worktrees`, made on first use (the variable is set only for pi run by the app). */
let worktreeStore: WorktreeStore | null = null;
const worktrees = () => (worktreeStore ??= new WorktreeStore(worktreesDirFromEnv()));

function branchOf(config: ChildConfig): string | null {
  return config.worktree ? (worktrees().of(config.worktree)?.branch ?? null) : null;
}

/**
 * Makes a subagent's worktree from the caller's checkout (its HEAD, so uncommitted changes are not in it).
 * @param owner The top-level session, with which it is removed.
 */
async function makeWorktree(cwd: string, label: string, owner: string): Promise<string> {
  const git = await gitInfo(cwd);
  if (!canWorktree(git)) throw new Error('worktree: true needs a git repository with at least one commit; start the subagent without it.');
  return worktrees().add(cwd, git.root, newWorktreeName(label), null, owner);
}

/** Prepended to every subagent's extra system prompt: where its reply goes. */
const CHILD_PROMPT = 'You are a subagent: another agent started you for one task, and your final reply goes back to it, not to a person. Do the task described in the first message, then end with a final reply that contains what was asked for, concise and without a transcript of your steps. Messages that arrive while you work come from that agent or from the user and may add information or change the task.';

/** Parameters of `subagent`, as plain JSON Schema (pi validates tool arguments against it). */
const SPAWN_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: { type: 'string', minLength: 1, description: 'The complete task. The subagent has not seen this conversation: include the goal, what is known, file paths, constraints, whether it may edit files, and what its final reply must contain.' },
    description: { type: 'string', maxLength: 200, description: 'A label of 3-5 words, at most 200 characters, shown to the user on the subagent card.' },
    background: { type: 'boolean', description: 'Default true: returns the subagent id at once, and the final reply arrives later as a message. false: this call waits and returns the final reply; use it only when your very next step needs the result.' },
    model: { type: 'string', description: 'provider/id of the model. Omit to use your model; set it only when the user or a skill asks.' },
    thinking: { type: 'string', enum: THINKING_LEVELS, description: 'Thinking level. Omit to use yours.' },
    tools: { type: 'array', items: { type: 'string' }, description: 'Names of the tools it may call directly, for example ["read", "bash"] for research. With "codemode" among them its scripts also reach the tools of the codemode namespaces. Omit to give it your tools.' },
    contextFiles: { type: 'boolean', description: 'Load the project\'s context files (AGENTS.md, CLAUDE.md). Default true.' },
    skills: { type: 'boolean', description: 'Load skills. Default true.' },
    systemPrompt: { type: 'string', description: 'Extra instructions appended to its system prompt, for a role or a reply format.' },
    maxTurns: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop after this many model turns of a run, 1 to 1000; the reply is then marked partial and the subagent can be continued with subagent_send.' },
    worktree: { type: 'boolean', description: 'Run it in its own git worktree on a new branch from your last commit (your uncommitted changes are not in it). Only for a subagent that edits files while you or other subagents edit too. Its commits stay on that branch: to get them into your checkout, merge the branch named in its result.' },
  },
} as const;

const SEND_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'message'],
  properties: {
    id: { type: 'string', description: 'Subagent id (sa-…).' },
    message: { type: 'string', minLength: 1, description: 'The new information, correction or follow-up task, written so it makes sense without this conversation.' },
  },
} as const;

interface SpawnParams {
  prompt: string;
  description?: string;
  background?: boolean;
  model?: string;
  thinking?: ThinkingLevel;
  tools?: string[];
  contextFiles?: boolean;
  skills?: boolean;
  systemPrompt?: string;
  maxTurns?: number;
  worktree?: boolean;
}

/** Where this instance sits in the subagent tree. */
interface Level {
  /** 0 for the session's own instance. */
  depth: number;
  /** The subagent this instance belongs to. */
  parentId: string | null;
  /** Folder of the tree's subagent files; null for the session's own instance (named after its session). */
  dir: string | null;
  /** The tree's top-level session; null for the session's own instance (its session). */
  rootId: string | null;
}

export function createSubagents(level: Level): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // The session's own instance always loads, so the main process's commands exist (an unknown
    // `/command` sent with RPC `prompt` would reach the model as text); tools only below the depth limit.
    const canSpawn = level.depth < maxDepth;
    if (!canSpawn && level.depth > 0) return;
    const dirOf = (ctx: ExtensionContext) => level.dir ?? subagentsDir(sessionsDirFromEnv(), ctx.sessionManager.getSessionId());
    // Not derived from `dir`: a subagent continued in a fork keeps its file in the parent's folder.
    const rootOf = (ctx: ExtensionContext) => level.rootId ?? ctx.sessionManager.getSessionId();

    async function spawn(params: SpawnParams, toolCallId: string, signal: AbortSignal | undefined, ctx: ExtensionContext): Promise<Child> {
      const id = `sa-${randomBytes(5).toString('hex')}`;
      const active = pi.getActiveTools();
      const config: ChildConfig = {
        depth: level.depth + 1,
        parentId: level.parentId,
        toolCallId,
        description: params.description ?? params.prompt.slice(0, 80),
        model: params.model ?? (ctx.model ? modelRef(ctx.model.provider, ctx.model.id) : null),
        thinking: params.thinking ?? ctx.thinkingLevel ?? pi.getThinkingLevel(),
        // The depth decides about the subagent tools. A subagent has no MCP servers.
        tools: (params.tools ?? active).filter((name) => !SUBAGENT_TOOLS.includes(name) && !isMcpTool(name)),
        contextFiles: params.contextFiles !== false,
        skills: params.skills !== false,
        systemPrompt: params.systemPrompt ?? null,
        maxTurns: params.maxTurns ?? null,
        worktree: params.worktree ? await makeWorktree(ctx.cwd, params.description ?? params.prompt, rootOf(ctx)) : null,
      };
      const env = envOf(ctx, rootOf(ctx));
      // The session id is the subagent's id, so `SessionManager.findById` finds its file later.
      let session: ChildSession;
      try {
        session = await openSession(id, config, env, SessionManager.create(config.worktree ?? ctx.cwd, dirOf(ctx), { id }));
        if (signal?.aborted) {
          session.dispose();
          throw new Error('stopped before the subagent started');
        }
      } catch (error) {
        const tree = config.worktree ? worktrees().of(config.worktree) : null;
        if (tree) await worktrees().remove(tree).catch(() => {});
        throw error;
      }
      // Not part of the model's context; read back when the subagent is continued from its file.
      session.sessionManager.appendCustomEntry(CONFIG_ENTRY, config);
      const child = newChild(id, config, env, { file: session.sessionFile ?? null, status: 'running', background: params.background !== false, startedAt: Date.now() });
      attach(child, session);
      children.set(id, child);
      return child;
    }

    // Notes sent while a run starts stand before its message, and start none themselves.
    pi.on('before_agent_start', () => {
      const note = (m: WakeMessage) => pi.sendMessage(m, { triggerTurn: false });
      for (const h of held) if (h.parentId === level.parentId) note(h.result);
      held = held.filter((h) => h.parentId !== level.parentId);
      for (const child of children.values()) {
        if (!child.untold || child.snapshot.parentId !== level.parentId) continue;
        child.untold = false;
        note(resultMessage(child));
      }
    });

    if (canSpawn) {
      pi.registerTool({
        name: SUBAGENT_TOOL,
        label: 'Subagent',
        description: [
          'Start a subagent: an agent with a fresh context that works on one task and returns only its final reply.',
          'It has not seen this conversation, so the prompt must be a complete brief.',
          'By default it runs in the background: you get its id at once and its final reply later as a message, while you keep working, start other subagents, or pass it new information with subagent_send.',
          `At most ${MAX_RUNNING_SUBAGENTS} run at once. Options you leave unset are yours: model, thinking, tools, context files, skills.`,
        ].join(' '),
        exposure: 'deferred',
        namespace: NAMESPACES.subagents,
        promptGuidelines: SPAWN_GUIDELINES,
        parameters: SPAWN_PARAMS as never,
        async execute(toolCallId, raw, signal, _onUpdate, ctx) {
          const params = raw as SpawnParams;
          if (running() >= MAX_RUNNING_SUBAGENTS) throw new Error(`${MAX_RUNNING_SUBAGENTS} subagents are already running. Their replies will arrive as messages; start this one after one of them finishes, or do the task yourself.`);
          starting++;
          let child: Child;
          try {
            child = await spawn(params, toolCallId, signal, ctx);
          } finally {
            starting--;
          }
          const { id } = child.snapshot;
          recordBackground(pi, { id, file: child.snapshot.file });
          if (child.snapshot.background) {
            void startRun(child, params.prompt);
            return textResult(`Started subagent ${id} in the background. Its final reply will arrive as a message. Do not poll, wait for it, guess its result, or redo its work: continue with work that does not overlap, or tell the user what is running and end your reply. ${STOP_TOOL} with this id stops it.`, { id, file: child.snapshot.file });
          }
          // Progress reaches the card through snapshots, not tool updates.
          const turn = ctx.signal;
          // A script that fails or times out ends its calls too, and the user stopped nothing then: only the end of the whole turn is theirs.
          const stopper = () => (!turn?.aborted ? 'agent' : level.depth > 0 ? (children.get(level.parentId!)?.stoppedBy ?? 'agent') : 'user');
          const abort = () => void stopChild(child, appClosed() ? null : stopper());
          signal?.addEventListener('abort', abort, { once: true });
          try {
            await startRun(child, params.prompt);
          } finally {
            signal?.removeEventListener('abort', abort);
          }
          return textResult(resultText(child), { id, file: child.snapshot.file });
        },
      });

      pi.registerTool({
        name: SUBAGENT_SEND_TOOL,
        label: 'Message subagent',
        description: 'Pass a message to a subagent you started: new information, a correction, or a follow-up task. A running subagent reads it after its current step. A finished or stopped one continues with its whole history, and its new final reply arrives as a message.',
        exposure: 'deferred',
        namespace: NAMESPACES.subagents,
        parameters: SEND_PARAMS as never,
        async execute(_toolCallId, raw, _signal, _onUpdate, ctx) {
          const { id, message } = raw as { id: string; message: string };
          const result = await sendTo(id, message, ctx, dirOf(ctx), rootOf(ctx));
          if (!result.ok) throw new Error(result.message);
          return textResult(result.how === 'steered' ? `Delivered to running subagent ${id}.` : `Subagent ${id} continues; its reply will arrive as a message.`, { id });
        },
      });
    }

    if (level.depth > 0) return;

    // The session's own instance ends the whole tree when its session is replaced or pi exits; the
    // last snapshots tell the main process that nothing runs any more.
    pi.on('session_shutdown', async () => {
      shutdowns++;
      for (const child of children.values()) {
        if (child.snapshot.status === 'running') {
          markStopped(child);
          child.waiting?.abort();
          await child.session?.abort();
        }
        if (child.timer) clearTimeout(child.timer);
        release(child);
      }
      children.clear();
      held = [];
      // Runs that end after this would notify through the ended session's context.
      publishNotify = null;
    });

    // The session's own instance: results, snapshots and the card commands of the main process.
    topPi = pi;
    setBackgroundKind({
      prefix: 'sa-',
      async stop(id) {
        const child = children.get(id);
        if (child?.snapshot.status !== 'running') return null;
        await stopChild(child, 'agent');
        return { text: `Stopped subagent ${id}. It can be continued later with subagent_send.` };
      },
      running: () => [...children.values()].filter((c) => c.snapshot.status === 'running').map((c) => `${c.snapshot.id} (${c.snapshot.description})`),
    });
    pi.on('session_start', (_event, ctx) => {
      publishNotify = (message) => ctx.ui.notify(message, 'info');
      // The main process asks for them (`LIST_COMMAND`): what is sent while pi starts reaches no session yet.
      restore(ctx.sessionManager.getBranch(), null, dirOf(ctx), envOf(ctx, rootOf(ctx)));
    });

    const reply = (ctx: ExtensionContext, nonce: string, value: { ok: true } | ListReply | ActionReply) => ctx.ui.notify(replyMessage(nonce, value), 'info');
    const invalid = (message: string): SubagentErrorReply => ({ ok: false, code: 'invalid-argument', message });

    pi.registerCommand(LIST_COMMAND, {
      description: 'nullcode: list subagents',
      handler: async (args, ctx) => {
        const nonce = args.trim();
        if (!NONCE.test(nonce)) return;
        reply(ctx, nonce, { ok: true, subagents: [...children.values()].map((c) => c.snapshot) });
      },
    });

    pi.registerCommand(STOP_COMMAND, {
      description: 'nullcode: stop a subagent',
      handler: async (args, ctx) => {
        const [nonce = '', id = ''] = args.trim().split(/\s+/);
        if (!NONCE.test(nonce)) return;
        const child = SUBAGENT_ID.test(id) ? children.get(id) : undefined;
        if (!child) return reply(ctx, nonce, { ok: false, code: 'not-found', message: `subagent ${id} is not running` });
        await stopChild(child, 'user');
        reply(ctx, nonce, { ok: true, snapshot: child.snapshot });
      },
    });

    pi.registerCommand(SEND_COMMAND, {
      description: 'nullcode: write to a subagent',
      handler: async (args, ctx) => {
        const [nonce = '', encoded = ''] = args.trim().split(/\s+/);
        if (!NONCE.test(nonce)) return;
        let request: unknown;
        try {
          request = decodeArg(encoded);
        } catch {
          return reply(ctx, nonce, invalid('malformed argument'));
        }
        const r: { id?: unknown; message?: unknown } = isRecord(request) ? request : {};
        if (typeof r.id !== 'string' || !SUBAGENT_ID.test(r.id) || typeof r.message !== 'string' || !r.message.trim()) return reply(ctx, nonce, invalid('expected { id, message }'));
        try {
          const result = await sendTo(r.id, r.message, ctx, dirOf(ctx), rootOf(ctx));
          reply(ctx, nonce, result.ok ? { ok: true, snapshot: result.child.snapshot } : result);
        } catch (error) {
          reply(ctx, nonce, { ok: false, code: 'failed', message: errorMessage(error) });
        }
      },
    });
  };
}

/** The session's own level. */
export default function subagents(pi: ExtensionAPI): void | Promise<void> {
  maxDepth = depthFromEnv(process.env[SUBAGENT_DEPTH_ENV]);
  return createSubagents({ depth: 0, parentId: null, dir: null, rootId: null })(pi);
}
