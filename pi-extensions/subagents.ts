/**
 * nullcode subagents: a pi extension with the tools `subagent`, `subagent_send` and
 * `subagent_stop`. A subagent is a pi `AgentSession` created in this pi process (pi's SDK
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
 * - A subagent is a session file like any other. Its call options are stored in it (a
 *   `nc-subagent` custom entry), its pi session is freed when a run ends, and writing to it later,
 *   after a restart too, opens the file again (`SessionManager.open`) with the same options.
 * - Nesting: a subagent at depth d gets these tools only while d < the depth setting
 *   (`NULLCODE_SUBAGENT_DEPTH`), so at the limit it has no way to start one.
 * - Keys: pi keeps them in memory only (runtime-env). Each subagent loads runtime-env, which
 *   registers them again from the process-wide stash, and checkpoints, which records its edits.
 * - A subagent trusts the project exactly when its caller does (`ctx.isProjectTrusted()`);
 *   `SettingsManager.create` would otherwise trust it.
 */
import { createAgentSession, createCodemodeExtension, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentToolResult, ExtensionAPI, ExtensionContext, ExtensionFactory, InlineExtension } from '@earendil-works/pi-coding-agent';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { errorMessage } from '../src/shared/errors.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../src/shared/extension-rpc.ts';
import { isRecord } from '../src/shared/guards.ts';
import { messageText, THINKING_LEVELS, type ThinkingLevel } from '../src/shared/pi-types.ts';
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
  SUBAGENT_STOP_TOOL,
  SUBAGENT_TOOL,
  SUBAGENT_TOOLS,
  type ActionReply,
  type ListReply,
  type SubagentErrorReply,
  type SubagentSnapshot,
} from '../src/shared/subagents.ts';
import checkpoints from './checkpoints.ts';
import runtimeEnv from './runtime-env.ts';

/** Snapshots of a running subagent are sent at most this often; status changes go out at once. */
const SNAPSHOT_INTERVAL_MS = 150;
/** Custom entry in a subagent's session file with its id and call options. */
const CONFIG_ENTRY = 'nc-subagent';

/** pi's `AgentSession`, as far as this extension uses it. */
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
}

/** Where a subagent runs: what its caller's context provides. */
interface ChildEnv {
  cwd: string;
  trusted: boolean;
  registry: ExtensionContext['modelRegistry'];
}

interface Child {
  snapshot: SubagentSnapshot;
  config: ChildConfig;
  env: ChildEnv;
  /** The live pi session while it runs; null between runs. */
  session: ChildSession | null;
  /** Opening the session again, while that is in progress. */
  opening: Promise<ChildSession> | null;
  unsubscribe: (() => void) | null;
  /** Whom a background result goes to. */
  owner: ExtensionAPI;
  /** Assistant turns of the current run (for `maxTurns`). */
  runTurns: number;
  /** Final reply of the last run. */
  lastText: string;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Process-wide state: one pi process runs one top-level session and every subagent below it, and
 * nested instances of this extension are created by this module, so they share it.
 */
const children = new Map<string, Child>();
/** Subagent calls past the limit check that have not registered their child yet (sibling calls run in parallel). */
let starting = 0;
/** Counts `session_shutdown`s: a subagent created across one is not kept. */
let shutdowns = 0;
/** The depth setting, read by the session's own instance. */
let maxDepth = 0;
/** Notify function of the top-level session (subagent sessions have no UI). */
let publishNotify: ((message: string) => void) | null = null;

function running(): number {
  let n = starting;
  for (const c of children.values()) if (c.snapshot.status === 'running') n++;
  return n;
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

/** Text of the last assistant message of a session. */
function lastAssistantText(messages: readonly unknown[]): string {
  const last = messages.findLast((m) => (m as { role: string }).role === 'assistant') as { content?: unknown } | undefined;
  return messageText(last?.content);
}

function clip(text: string): string {
  return text.length <= MAX_RESULT_CHARS ? text : `${text.slice(0, MAX_RESULT_CHARS)}\n\n[truncated: the full reply is in the subagent's session file]`;
}

function textResult<T>(text: string, details: T): AgentToolResult<T> {
  return { content: [{ type: 'text', text }], details };
}

/** What the caller's model reads back about a run. */
function resultText(child: Child): string {
  const s = child.snapshot;
  const head = `<subagent_result id="${s.id}" status="${s.status}"${s.partial ? ' partial="true"' : ''}>`;
  const body = s.status === 'error' ? `Error: ${s.error ?? 'unknown'}` : s.status === 'stopped' ? 'Stopped before it finished.' : child.lastText;
  return `${head}\n${clip(body)}\n</subagent_result>`;
}

type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } };

/** Adds an assistant message's usage to a snapshot. */
function addUsage(s: SubagentSnapshot, usage: Usage | undefined): void {
  if (!usage) return;
  s.usage.input += usage.input;
  s.usage.output += usage.output;
  s.usage.cacheRead += usage.cacheRead;
  s.usage.cacheWrite += usage.cacheWrite;
  s.usage.cost += usage.cost.total;
}

/** Folds a session event into the snapshot. */
function onChildEvent(child: Child, event: { type: string; [key: string]: unknown }): void {
  const s = child.snapshot;
  switch (event.type) {
    case 'tool_execution_start':
      s.activity = String(event['toolName']);
      publish(child);
      break;
    case 'tool_execution_end':
      s.activity = null;
      publish(child);
      break;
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
    default:
      break;
  }
}

/**
 * Creates the pi session of a subagent from its options.
 * @param sessionManager A new session in the subagents folder, or its file opened again.
 * @param id The subagent's id (nested subagents name it as their parent).
 */
async function openSession(id: string, config: ChildConfig, env: ChildEnv, sessionManager: SessionManager): Promise<ChildSession> {
  const agentDir = process.env['PI_CODING_AGENT_DIR'];
  if (!agentDir) throw new Error('PI_CODING_AGENT_DIR is not set');
  let model;
  if (config.model) {
    const slash = config.model.indexOf('/');
    model = slash > 0 ? env.registry.find(config.model.slice(0, slash), config.model.slice(slash + 1)) : undefined;
    if (!model) throw new Error(`unknown model ${config.model}; use provider/id`);
  }
  const nests = config.depth < maxDepth;
  const factories: InlineExtension[] = [
    { name: 'nullcode-runtime-env', factory: runtimeEnv },
    { name: 'nullcode-checkpoints', factory: checkpoints },
    { name: 'nullcode-subagents', factory: createSubagents({ depth: config.depth, parentId: id, dir: sessionManager.getSessionDir() }) },
  ];
  if (config.tools.includes('codemode')) factories.push(createCodemodeExtension());
  const settingsManager = SettingsManager.create(env.cwd, agentDir, { projectTrusted: env.trusted });
  const loader = new DefaultResourceLoader({
    cwd: env.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    extensionFactories: factories,
    noSkills: !config.skills,
    noContextFiles: !config.contextFiles,
    noPromptTemplates: true,
    noThemes: true,
    appendSystemPrompt: config.systemPrompt ? [CHILD_PROMPT, config.systemPrompt] : [CHILD_PROMPT],
  });
  const generation = shutdowns;
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: env.cwd,
    agentDir,
    ...(model ? { model } : {}),
    thinkingLevel: config.thinking,
    tools: nests ? [...config.tools, ...SUBAGENT_TOOLS] : config.tools,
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

/** Makes sure a subagent has a live pi session, opening its file again after an earlier run. */
function ensureSession(child: Child): Promise<ChildSession> {
  if (child.session) return Promise.resolve(child.session);
  const file = child.snapshot.file;
  if (!file) return Promise.reject(new Error(`subagent ${child.snapshot.id} has no session file`));
  child.opening ??= openSession(child.snapshot.id, child.config, child.env, SessionManager.open(file))
    .then((session) => {
      child.session = session;
      child.unsubscribe = session.subscribe((event) => onChildEvent(child, event as unknown as { type: string }));
      return session;
    })
    .finally(() => { child.opening = null; });
  return child.opening;
}

/** Frees a subagent's pi session; its file and snapshot stay. */
function release(child: Child): void {
  child.unsubscribe?.();
  child.unsubscribe = null;
  child.session?.dispose();
  child.session = null;
}

/**
 * Runs a subagent, settles its snapshot when the run ends and frees its session; a background
 * subagent then reports to its caller (a stopped one already did).
 * @param child The subagent.
 * @param text The prompt.
 */
function startRun(child: Child, text: string): Promise<void> {
  const s = child.snapshot;
  s.status = 'running';
  s.partial = false;
  s.error = null;
  s.endedAt = null;
  child.runTurns = 0;
  publish(child, true);
  return (async () => {
    try {
      const session = await ensureSession(child);
      await session.prompt(text);
      const last = session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (last?.role === 'assistant' && last.stopReason === 'error') throw new Error(last.errorMessage ?? 'model error');
      child.lastText = lastAssistantText(session.messages);
      if (s.status === 'running') s.status = 'idle';
    } catch (error) {
      if (s.status === 'running') {
        s.status = 'error';
        s.error = errorMessage(error);
      }
    }
    s.activity = null;
    s.endedAt = Date.now();
    release(child);
    publish(child, true);
    if (s.status !== 'stopped' && s.background) notifyOwner(child, true);
  })();
}

/**
 * Hands a background subagent's result to its caller as a message.
 * @param wake Start a turn when the caller is idle (a stopped subagent only leaves a note).
 */
function notifyOwner(child: Child, wake: boolean): void {
  const s = child.snapshot;
  const message = { customType: RESULT_MESSAGE, content: resultText(child), display: true, details: { id: s.id, status: s.status } };
  const parent = s.parentId ? children.get(s.parentId) : undefined;
  if (!parent) {
    // The session itself, or (for a subagent continued from its file) whoever continued it.
    child.owner.sendMessage(message, { deliverAs: 'followUp', triggerTurn: wake });
    return;
  }
  if (parent.snapshot.status === 'stopped') return;
  if (parent.session) {
    void parent.session.sendCustomMessage(message, { deliverAs: 'followUp', triggerTurn: wake });
    return;
  }
  // A finished parent subagent continues through `startRun`, so its run is tracked and its own
  // reply goes on up; a note that should not wake it is dropped.
  if (wake) {
    parent.snapshot.background = true;
    void startRun(parent, resultText(child));
  }
}

/** Stops a subagent's current run; it can be continued later. */
async function stopChild(child: Child): Promise<void> {
  const s = child.snapshot;
  if (s.status !== 'running') return;
  s.status = 'stopped';
  s.activity = null;
  s.endedAt = Date.now();
  publish(child, true);
  // Its own subagents report to it, so they stop with it.
  for (const c of [...children.values()]) if (c.snapshot.parentId === s.id) await stopChild(c);
  await child.session?.abort();
  if (s.background) notifyOwner(child, false);
}

/**
 * Finds a subagent: in memory, or from its session file, located through the `subagent` tool
 * result in the caller's session (forks and clones copy it) or given by the main process.
 * @returns The subagent, or null when there is no such subagent.
 */
async function findChild(id: string, ctx: ExtensionContext, owner: ExtensionAPI, file?: string): Promise<Child | null> {
  const known = children.get(id);
  if (known) return known;
  file ??= fileOf(id, ctx);
  if (!file) return null;
  const sessionManager = SessionManager.open(file);
  const entries = sessionManager.getEntries();
  const stored = entries.find((e) => e.type === 'custom' && (e as { customType?: string }).customType === CONFIG_ENTRY) as { data?: { id?: unknown; config?: ChildConfig } } | undefined;
  if (stored?.data?.id !== id || !stored.data.config) return null;
  const config = stored.data.config;
  const snapshot: SubagentSnapshot = {
    id,
    parentId: config.parentId,
    toolCallId: config.toolCallId,
    depth: config.depth,
    description: config.description,
    background: true,
    status: 'idle',
    partial: false,
    file,
    model: config.model,
    thinking: config.thinking,
    turns: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
    activity: null,
    startedAt: Date.parse((entries[0] as { timestamp?: string } | undefined)?.timestamp ?? '') || Date.now(),
    endedAt: null,
    error: null,
  };
  const messages = entries.flatMap((e) => (e.type === 'message' ? [(e as { message: unknown }).message] : []));
  for (const m of messages as Array<{ role: string; usage?: Usage }>) {
    if (m.role !== 'assistant') continue;
    snapshot.turns++;
    addUsage(snapshot, m.usage);
  }
  const child: Child = {
    snapshot,
    config,
    env: { cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), registry: ctx.modelRegistry },
    session: null,
    opening: null,
    unsubscribe: null,
    owner,
    runTurns: 0,
    lastText: lastAssistantText(messages),
    timer: null,
  };
  children.set(id, child);
  return child;
}

/** The session file of a subagent the caller started, from its `subagent` tool result. */
function fileOf(id: string, ctx: ExtensionContext): string | undefined {
  for (const e of ctx.sessionManager.getEntries()) {
    if (e.type !== 'message') continue;
    const m = (e as { message: { role: string; toolName?: string; details?: unknown } }).message;
    if (m.role !== 'toolResult' || m.toolName !== SUBAGENT_TOOL || !isRecord(m.details)) continue;
    if (m.details['id'] === id && typeof m.details['file'] === 'string') return m.details['file'];
  }
  return undefined;
}

/**
 * Writes to a subagent: into its running turn, or as a new run of a finished or stopped one.
 * @param file Its session file, when the caller knows it (the main process does).
 * @returns How the message was delivered, or an error.
 */
async function sendTo(id: string, message: string, ctx: ExtensionContext, owner: ExtensionAPI, file?: string): Promise<{ ok: true; how: 'steered' | 'resumed'; child: Child } | SubagentErrorReply> {
  const child = await findChild(id, ctx, owner, file);
  if (!child) return { ok: false, code: 'not-found', message: `no subagent ${id}` };
  if (child.snapshot.status === 'running') {
    // A run that is still opening its file has its session a moment later.
    await (await ensureSession(child)).steer(message);
    return { ok: true, how: 'steered', child };
  }
  if (running() >= MAX_RUNNING_SUBAGENTS) return { ok: false, code: 'limit', message: `${MAX_RUNNING_SUBAGENTS} subagents are already running` };
  // A continued run always reports back like a background one: its caller is not waiting on a tool call.
  child.snapshot.background = true;
  void startRun(child, message);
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

/** One line in the system prompt's tools section (pi lists extension tools only with a snippet). */
const SPAWN_SNIPPET = 'Delegate a self-contained task to an agent with a fresh context; only its final reply comes back';
const SEND_SNIPPET = 'Pass new information, a correction or a follow-up task to a subagent you started';
const STOP_SNIPPET = 'Stop a subagent you started';

/** Rules added to the system prompt while `subagent` is active. */
const SPAWN_GUIDELINES = [
  'Use subagent for self-contained work that would otherwise fill your context: broad searches across the codebase, reading many files to answer one question, commands with long output, an independent review, or independent parts of a task that can run in parallel.',
  'Do not use subagent for a known file path, a specific symbol, or anything a few of your own tool calls settle; use the tools directly. Do not hand subagent the step your next action depends on, or the overall plan: decide those yourself.',
  'A subagent does not see this conversation. Write the subagent prompt as a complete brief: the goal and why it matters, what is already known or ruled out, file paths, constraints, whether it may edit files or should only research, how to check its work, and exactly what its final reply must contain.',
  'Start independent subagents together, with several subagent calls in one message. Give subagents that edit files separate files, and tell each that others may be changing the project at the same time.',
  'subagent runs in the background by default: its final reply arrives later as a message. Do not poll, wait for it, guess its result, or redo its work; continue with work that does not overlap, or tell the user what is running and end your reply. Pass background: false only when your very next step needs the result.',
  'When the user adds information or changes the task of a subagent you started, pass it with subagent_send instead of starting a new subagent; a new one starts with no memory.',
  'The user does not see a subagent\'s reply: tell them what matters in it. The reply says what the subagent meant to do; check the files it changed before reporting work as done.',
  'Leave the subagent model and thinking options unset unless the user or a skill asks for them.',
];

/** Prepended to every subagent's extra system prompt: where its reply goes. */
const CHILD_PROMPT = 'You are a subagent: another agent started you for one task, and your final reply goes back to it, not to a person. Do the task described in the first message, then end with a final reply that contains what was asked for, concise and without a transcript of your steps. Messages that arrive while you work come from that agent or from the user and may add information or change the task.';

/** Parameters of `subagent`, as plain JSON Schema (pi validates tool arguments against it). */
const SPAWN_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: { type: 'string', minLength: 1, description: 'The complete task. The subagent has not seen this conversation: include the goal, what is known, file paths, constraints, whether it may edit files, and what its final reply must contain.' },
    description: { type: 'string', maxLength: 200, description: 'A short label of 3-5 words, shown to the user on the subagent card.' },
    background: { type: 'boolean', description: 'Default true: returns the subagent id at once, and the final reply arrives later as a message. false: this call waits and returns the final reply; use it only when your very next step needs the result.' },
    model: { type: 'string', description: 'provider/id of the model. Omit to use your model; set it only when the user or a skill asks.' },
    thinking: { type: 'string', enum: THINKING_LEVELS, description: 'Thinking level. Omit to use yours.' },
    tools: { type: 'array', items: { type: 'string' }, description: 'Names of the tools it may use, for example read-only tools for research. Omit to give it your active tools.' },
    contextFiles: { type: 'boolean', description: 'Load the project\'s context files (AGENTS.md, CLAUDE.md). Default true.' },
    skills: { type: 'boolean', description: 'Load skills. Default true.' },
    systemPrompt: { type: 'string', description: 'Extra instructions appended to its system prompt, for a role or a reply format.' },
    maxTurns: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop after this many model turns of a run; the reply is then marked partial and the subagent can be continued with subagent_send.' },
  },
} as const;

const SEND_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'message'],
  properties: {
    id: { type: 'string', description: 'Subagent id.' },
    message: { type: 'string', minLength: 1, description: 'The new information, correction or follow-up task, written so it makes sense without this conversation.' },
  },
} as const;

const STOP_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', description: 'Subagent id.' } },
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
}

/** Where this instance sits in the subagent tree. */
interface Level {
  /** 0 for the session's own instance. */
  depth: number;
  /** The subagent this instance belongs to. */
  parentId: string | null;
  /** Folder of subagent session files; null for the session's own instance (named after its session). */
  dir: string | null;
}

/**
 * Builds the extension for one level of the tree.
 * @param level Depth, the subagent this instance belongs to, and where files go.
 */
export function createSubagents(level: Level): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // The session's own instance always loads, so the main process's commands exist (an unknown
    // `/command` sent with RPC `prompt` would reach the model as text); tools only below the depth limit.
    const canSpawn = level.depth < maxDepth;
    if (!canSpawn && level.depth > 0) return;

    async function spawn(params: SpawnParams, toolCallId: string, ctx: ExtensionContext): Promise<Child> {
      const agentDir = process.env['PI_CODING_AGENT_DIR'];
      if (!agentDir) throw new Error('PI_CODING_AGENT_DIR is not set');
      const id = `sa-${randomBytes(5).toString('hex')}`;
      const model = params.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : null);
      const config: ChildConfig = {
        depth: level.depth + 1,
        parentId: level.parentId,
        toolCallId,
        description: params.description ?? params.prompt.slice(0, 80),
        model,
        thinking: params.thinking ?? ctx.thinkingLevel ?? pi.getThinkingLevel(),
        tools: (params.tools ?? pi.getActiveTools()).filter((name) => !SUBAGENT_TOOLS.includes(name)),
        contextFiles: params.contextFiles !== false,
        skills: params.skills !== false,
        systemPrompt: params.systemPrompt ?? null,
        maxTurns: params.maxTurns ?? null,
      };
      const env: ChildEnv = { cwd: ctx.cwd, trusted: ctx.isProjectTrusted(), registry: ctx.modelRegistry };
      const dir = level.dir ?? path.join(agentDir, 'subagents', ctx.sessionManager.getSessionId());
      const session = await openSession(id, config, env, SessionManager.create(ctx.cwd, dir));
      // Not part of the model's context; read back when the subagent is continued from its file.
      session.sessionManager.appendCustomEntry(CONFIG_ENTRY, { id, config });
      const snapshot: SubagentSnapshot = {
        id,
        parentId: config.parentId,
        toolCallId,
        depth: config.depth,
        description: config.description,
        background: params.background !== false,
        status: 'running',
        partial: false,
        file: session.sessionFile ?? null,
        model: session.model ? `${session.model.provider}/${session.model.id}` : null,
        thinking: session.thinkingLevel,
        turns: 0,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
        activity: null,
        startedAt: Date.now(),
        endedAt: null,
        error: null,
      };
      const child: Child = { snapshot, config, env, session, opening: null, unsubscribe: null, owner: pi, runTurns: 0, lastText: '', timer: null };
      child.unsubscribe = session.subscribe((event) => onChildEvent(child, event as unknown as { type: string }));
      children.set(id, child);
      return child;
    }

    if (canSpawn) {
      pi.registerTool({
        name: SUBAGENT_TOOL,
        label: 'Subagent',
        description: [
          'Start a subagent: an agent with a fresh context that works on one task and returns only its final reply.',
          'It has not seen this conversation, so the prompt must be a complete brief.',
          'By default it runs in the background: you get its id at once and its final reply later as a message, while you keep working, start other subagents, or pass it new information with subagent_send.',
          `At most ${MAX_RUNNING_SUBAGENTS} run at once. Options you leave unset are yours: model, thinking, active tools, context files, skills.`,
        ].join(' '),
        promptSnippet: SPAWN_SNIPPET,
        promptGuidelines: SPAWN_GUIDELINES,
        parameters: SPAWN_PARAMS as never,
        async execute(toolCallId, raw, signal, _onUpdate, ctx) {
          const params = raw as SpawnParams;
          if (running() >= MAX_RUNNING_SUBAGENTS) throw new Error(`${MAX_RUNNING_SUBAGENTS} subagents are already running. Their replies will arrive as messages; start this one after one of them finishes, or do the task yourself.`);
          starting++;
          let child: Child;
          try {
            child = await spawn(params, toolCallId, ctx);
          } finally {
            starting--;
          }
          const { id } = child.snapshot;
          if (child.snapshot.background) {
            void startRun(child, params.prompt);
            return textResult(`Started subagent ${id} in the background. Its final reply will arrive as a message. Do not poll, wait for it, guess its result, or redo its work: continue with work that does not overlap, or tell the user what is running and end your reply.`, { id, file: child.snapshot.file });
          }
          // Progress reaches the card through snapshots, not tool updates.
          const abort = () => void stopChild(child);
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
        promptSnippet: SEND_SNIPPET,
        parameters: SEND_PARAMS as never,
        async execute(_toolCallId, raw, _signal, _onUpdate, ctx) {
          const { id, message } = raw as { id: string; message: string };
          const result = await sendTo(id, message, ctx, pi);
          if (!result.ok) throw new Error(result.message);
          return textResult(result.how === 'steered' ? `Delivered to running subagent ${id}.` : `Subagent ${id} continues; its reply will arrive as a message.`, { id });
        },
      });

      pi.registerTool({
        name: SUBAGENT_STOP_TOOL,
        label: 'Stop subagent',
        description: 'Stop the current work of a subagent you started, for example when its task is no longer needed. It can be continued later with subagent_send.',
        promptSnippet: STOP_SNIPPET,
        parameters: STOP_PARAMS as never,
        async execute(_toolCallId, raw) {
          const { id } = raw as { id: string };
          const child = children.get(id);
          if (!child) throw new Error(`subagent ${id} is not running`);
          await stopChild(child);
          return textResult(`Stopped subagent ${id}.`, { id });
        },
      });
    }

    if (level.depth > 0) return;

    // The session's own instance ends the whole tree when its session is replaced or pi exits; the
    // last snapshots tell the main process that nothing runs any more.
    pi.on('session_shutdown', async () => {
      shutdowns++;
      for (const child of children.values()) {
        const s = child.snapshot;
        if (s.status === 'running') {
          s.status = 'stopped';
          s.activity = null;
          s.endedAt = Date.now();
          publish(child, true);
          await child.session?.abort();
        }
        if (child.timer) clearTimeout(child.timer);
        release(child);
      }
      children.clear();
      // Runs that end after this would notify through the ended session's context.
      publishNotify = null;
    });

    // The session's own instance: snapshots and the card commands of the main process.
    pi.on('session_start', (_event, ctx) => {
      publishNotify = (message) => ctx.ui.notify(message, 'info');
    });

    const reply = (ctx: ExtensionContext, nonce: string, value: ListReply | ActionReply) => ctx.ui.notify(replyMessage(nonce, value), 'info');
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
        await stopChild(child);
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
        const r: { id?: unknown; message?: unknown; file?: unknown } = isRecord(request) ? request : {};
        if (typeof r.id !== 'string' || !SUBAGENT_ID.test(r.id) || typeof r.message !== 'string' || !r.message.trim() || (r.file !== undefined && typeof r.file !== 'string')) return reply(ctx, nonce, invalid('expected { id, message, file? }'));
        const agentDir = process.env['PI_CODING_AGENT_DIR'] ?? '';
        // The main process checked the path too; a file outside the subagents folder is never opened.
        const file = typeof r.file === 'string' && path.resolve(r.file).startsWith(path.join(agentDir, 'subagents') + path.sep) ? r.file : undefined;
        try {
          const result = await sendTo(r.id, r.message, ctx, pi, file);
          reply(ctx, nonce, result.ok ? { ok: true, snapshot: result.child.snapshot } : result);
        } catch (error) {
          reply(ctx, nonce, { ok: false, code: 'not-found', message: errorMessage(error) });
        }
      },
    });
  };
}

/** Extension entry point: the session's own level. */
export default function subagents(pi: ExtensionAPI): void | Promise<void> {
  maxDepth = depthFromEnv(process.env[SUBAGENT_DEPTH_ENV]);
  return createSubagents({ depth: 0, parentId: null, dir: null })(pi);
}
