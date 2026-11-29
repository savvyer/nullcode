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
 *   into the running turn) or to a finished one (a new run with the whole history).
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
import { isRecord } from '../src/shared/guards.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../src/shared/extension-rpc.ts';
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

/** pi's `AgentSession`, as far as this extension uses it. */
type ChildSession = Awaited<ReturnType<typeof createAgentSession>>['session'];

interface Child {
  snapshot: SubagentSnapshot;
  session: ChildSession;
  /** The caller's `pi`, for the background result message. */
  owner: ExtensionAPI;
  maxTurns: number | null;
  /** Assistant turns of the current run (for `maxTurns`). */
  runTurns: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Unsubscribes from and disposes of the session; a stopped subagent keeps only its snapshot. */
  release: () => void;
}

/**
 * Process-wide state: one pi process runs one top-level session and every subagent below it, and
 * nested instances of this extension are created by this module, so they share it.
 */
const children = new Map<string, Child>();
/** Counts `session_shutdown`s: a subagent created across one is not kept. */
let shutdowns = 0;
/** Subagent calls past the limit check that have not registered their child yet (sibling calls run in parallel). */
let starting = 0;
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
function lastAssistantText(session: ChildSession): string {
  const last = session.messages.findLast((m) => (m as { role: string }).role === 'assistant') as { content?: unknown } | undefined;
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
  const body = s.status === 'error' ? `Error: ${s.error ?? 'unknown'}` : s.status === 'stopped' ? 'Stopped before it finished.' : lastAssistantText(child.session);
  return `${head}\n${clip(body)}\n</subagent_result>`;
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
      const m = event['message'] as { role: string; stopReason?: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } } };
      if (m.role !== 'assistant') break;
      s.turns++;
      child.runTurns++;
      if (m.usage) {
        s.usage.input += m.usage.input;
        s.usage.output += m.usage.output;
        s.usage.cacheRead += m.usage.cacheRead;
        s.usage.cacheWrite += m.usage.cacheWrite;
        s.usage.cost += m.usage.cost.total;
      }
      if (s.file === null) s.file = child.session.sessionFile ?? null;
      // Only a turn that asked for tools leads to another one; a final reply is not cut short.
      if (child.maxTurns !== null && child.runTurns >= child.maxTurns && m.stopReason === 'toolUse') {
        s.partial = true;
        void child.session.abort();
      }
      publish(child);
      break;
    }
    default:
      break;
  }
}

/**
 * Starts a run of a subagent and settles its snapshot when the run ends; a background subagent
 * then reports to its caller (a stopped one already did).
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
      await child.session.prompt(text);
      const last = child.session.messages.at(-1) as { role?: string; stopReason?: string; errorMessage?: string } | undefined;
      if (last?.role === 'assistant' && last.stopReason === 'error') throw new Error(last.errorMessage ?? 'model error');
      if (s.status === 'running') s.status = 'idle';
    } catch (error) {
      if (s.status === 'running') {
        s.status = 'error';
        s.error = errorMessage(error);
      }
    }
    s.activity = null;
    s.endedAt = Date.now();
    if (s.file === null) s.file = child.session.sessionFile ?? null;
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
  const parent = s.parentId ? children.get(s.parentId) : undefined;
  if (s.parentId && (!parent || parent.snapshot.status === 'stopped')) return;
  // A caller that is a finished subagent continues through `startRun`, so its run is tracked
  // and its own reply goes on up; pi would otherwise start that turn unseen.
  if (parent && wake && parent.snapshot.status !== 'running') {
    parent.snapshot.background = true;
    void startRun(parent, resultText(child));
    return;
  }
  child.owner.sendMessage({ customType: RESULT_MESSAGE, content: resultText(child), display: true, details: { id: s.id, status: s.status } }, { deliverAs: 'followUp', triggerTurn: wake });
}

/** Stops a subagent for good and frees its session. */
async function stopChild(child: Child): Promise<void> {
  const s = child.snapshot;
  if (s.status === 'stopped') return;
  s.status = 'stopped';
  s.activity = null;
  s.endedAt = Date.now();
  publish(child, true);
  // Its own subagents report to it, so they end with it.
  for (const c of [...children.values()]) if (c.snapshot.parentId === s.id) await stopChild(c);
  await child.session.abort();
  if (s.background) notifyOwner(child, false);
  child.release();
}

/**
 * Writes to a subagent: into its running turn, or as a new run of a finished one.
 * @returns How the message was delivered, or an error.
 */
async function sendTo(id: string, message: string): Promise<{ ok: true; how: 'steered' | 'resumed'; child: Child } | SubagentErrorReply> {
  const child = children.get(id);
  if (!child) return { ok: false, code: 'not-found', message: `no subagent ${id}` };
  if (child.snapshot.status === 'stopped') return { ok: false, code: 'stopped', message: `subagent ${id} was stopped and cannot continue` };
  if (child.snapshot.status === 'running') {
    await child.session.steer(message);
    return { ok: true, how: 'steered', child };
  }
  if (running() >= MAX_RUNNING_SUBAGENTS) return { ok: false, code: 'limit', message: `${MAX_RUNNING_SUBAGENTS} subagents are already running` };
  // A resumed run always reports back like a background one: its caller is not waiting on a tool call.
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
    maxTurns: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop after this many model turns; the reply is then marked partial and the subagent can be continued with subagent_send.' },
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
  maxDepth: number;
  parentId: string | null;
  /** Session id of the top-level session (subagent files are grouped under it). */
  rootSessionId: string | null;
}

/**
 * Builds the extension for one level of the tree.
 * @param level Depth, limit, and the subagent this instance belongs to.
 */
export function createSubagents(level: Level): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    // The session's own instance always loads, so the main process's commands exist (an unknown
    // `/command` sent with RPC `prompt` would reach the model as text); tools only below the depth limit.
    const canSpawn = level.depth < level.maxDepth;
    if (!canSpawn && level.depth > 0) return;

    async function spawn(params: SpawnParams, toolCallId: string, ctx: ExtensionContext): Promise<Child> {
      const agentDir = process.env['PI_CODING_AGENT_DIR'];
      if (!agentDir) throw new Error('PI_CODING_AGENT_DIR is not set');
      let model = ctx.model;
      if (params.model) {
        const slash = params.model.indexOf('/');
        model = slash > 0 ? ctx.modelRegistry.find(params.model.slice(0, slash), params.model.slice(slash + 1)) : undefined;
        if (!model) throw new Error(`unknown model ${params.model}; use provider/id`);
      }
      const tools = (params.tools ?? pi.getActiveTools()).filter((name) => !SUBAGENT_TOOLS.includes(name));
      const rootSessionId = level.rootSessionId ?? ctx.sessionManager.getSessionId();
      const id = `sa-${randomBytes(5).toString('hex')}`;
      const factories: InlineExtension[] = [
        { name: 'nullcode-runtime-env', factory: runtimeEnv },
        { name: 'nullcode-checkpoints', factory: checkpoints },
        { name: 'nullcode-subagents', factory: createSubagents({ depth: level.depth + 1, maxDepth: level.maxDepth, parentId: id, rootSessionId }) },
      ];
      if (tools.includes('codemode')) factories.push(createCodemodeExtension());
      const settingsManager = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() });
      const loader = new DefaultResourceLoader({
        cwd: ctx.cwd,
        agentDir,
        settingsManager,
        noExtensions: true,
        extensionFactories: factories,
        noSkills: params.skills === false,
        noContextFiles: params.contextFiles === false,
        noPromptTemplates: true,
        noThemes: true,
        appendSystemPrompt: params.systemPrompt ? [CHILD_PROMPT, params.systemPrompt] : [CHILD_PROMPT],
      });
      const generation = shutdowns;
      await loader.reload();
      const thinking = params.thinking ?? ctx.thinkingLevel ?? pi.getThinkingLevel();
      const { session } = await createAgentSession({
        cwd: ctx.cwd,
        agentDir,
        ...(model ? { model } : {}),
        thinkingLevel: thinking,
        tools: level.depth + 1 < level.maxDepth ? [...tools, ...SUBAGENT_TOOLS] : tools,
        resourceLoader: loader,
        settingsManager,
        sessionManager: SessionManager.create(ctx.cwd, path.join(agentDir, 'subagents', rootSessionId)),
      });
      if (shutdowns !== generation) {
        session.dispose();
        throw new Error('the session ended while the subagent was starting');
      }
      const snapshot: SubagentSnapshot = {
        id,
        parentId: level.parentId,
        toolCallId,
        depth: level.depth + 1,
        description: params.description ?? params.prompt.slice(0, 80),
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
      const child: Child = { snapshot, session, owner: pi, maxTurns: params.maxTurns ?? null, runTurns: 0, timer: null, release: () => {} };
      const unsubscribe = session.subscribe((event) => onChildEvent(child, event as unknown as { type: string }));
      child.release = () => {
        child.release = () => {};
        if (child.timer) clearTimeout(child.timer);
        unsubscribe();
        session.dispose();
      };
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
        description: 'Pass a message to a subagent you started: new information, a correction, or a follow-up task. A running subagent reads it after its current step. A finished one continues with its whole history, and its new final reply arrives as a message. A stopped one cannot be continued.',
        promptSnippet: SEND_SNIPPET,
        parameters: SEND_PARAMS as never,
        async execute(_toolCallId, raw) {
          const { id, message } = raw as { id: string; message: string };
          const result = await sendTo(id, message);
          if (!result.ok) throw new Error(result.message);
          return textResult(result.how === 'steered' ? `Delivered to running subagent ${id}.` : `Subagent ${id} continues; its reply will arrive as a message.`, { id });
        },
      });

      pi.registerTool({
        name: SUBAGENT_STOP_TOOL,
        label: 'Stop subagent',
        description: 'Stop a subagent you started, for example when its task is no longer needed. A stopped subagent cannot be continued.',
        promptSnippet: STOP_SNIPPET,
        parameters: STOP_PARAMS as never,
        async execute(_toolCallId, raw) {
          const { id } = raw as { id: string };
          const child = children.get(id);
          if (!child) throw new Error(`no subagent ${id}`);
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
          await child.session.abort();
        }
        child.release();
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
        if (!child) return reply(ctx, nonce, { ok: false, code: 'not-found', message: `no subagent ${id}` });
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
        const r: { id?: unknown; message?: unknown } = isRecord(request) ? request : {};
        if (typeof r.id !== 'string' || !SUBAGENT_ID.test(r.id) || typeof r.message !== 'string' || !r.message.trim()) return reply(ctx, nonce, invalid('expected { id, message }'));
        const result = await sendTo(r.id, r.message);
        reply(ctx, nonce, result.ok ? { ok: true, snapshot: result.child.snapshot } : result);
      },
    });
  };
}

/** Extension entry point: the session's own level. */
export default function subagents(pi: ExtensionAPI): void | Promise<void> {
  return createSubagents({ depth: 0, maxDepth: depthFromEnv(process.env[SUBAGENT_DEPTH_ENV]), parentId: null, rootSessionId: null })(pi);
}
