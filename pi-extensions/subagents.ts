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
import { NONCE, replyMessage } from '../src/shared/extension-rpc.ts';
import type { ThinkingLevel } from '../src/shared/pi-types.ts';
import { decodeArg } from '../src/shared/checkpoints.ts';
import {
  depthFromEnv,
  eventMessage,
  LIST_COMMAND,
  MAX_RESULT_CHARS,
  MAX_RUNNING_SUBAGENTS,
  RESULT_MESSAGE,
  SEND_COMMAND,
  STOP_COMMAND,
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

const THINKING_LEVELS: readonly ThinkingLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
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
  run: Promise<void> | null;
  timer: ReturnType<typeof setTimeout> | null;
  unsubscribe: () => void;
}

/**
 * Process-wide state: one pi process runs one top-level session and every subagent below it, and
 * nested instances of this extension are created by this module, so they share it.
 */
const children = new Map<string, Child>();
/** Notify function of the top-level session (subagent sessions have no UI). */
let publishNotify: ((message: string) => void) | null = null;

function running(): number {
  let n = 0;
  for (const c of children.values()) if (c.snapshot.status === 'running') n++;
  return n;
}

function publish(child: Child, now = false): void {
  if (!now) {
    child.timer ??= setTimeout(() => {
      child.timer = null;
      publishNotify?.(eventMessage(child.snapshot));
    }, SNAPSHOT_INTERVAL_MS);
    return;
  }
  if (child.timer) clearTimeout(child.timer);
  child.timer = null;
  publishNotify?.(eventMessage(child.snapshot));
}

/** Text of the last assistant message of a session. */
function lastAssistantText(session: ChildSession): string {
  const messages = session.messages;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role: string; content?: unknown };
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    return m.content.filter((p: { type: string }) => p.type === 'text').map((p: { text: string }) => p.text).join('');
  }
  return '';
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
      const m = event['message'] as { role: string; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: { total: number } } };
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
      if (child.maxTurns !== null && child.runTurns >= child.maxTurns && child.session.isStreaming) {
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
 * Starts a run of a subagent and settles its snapshot when the run ends.
 * @param child The subagent.
 * @param text The prompt.
 * @param onDone Called after the run with the final status (not after `stop`).
 */
function startRun(child: Child, text: string, onDone: (child: Child) => void): Promise<void> {
  const s = child.snapshot;
  s.status = 'running';
  s.partial = false;
  s.error = null;
  s.endedAt = null;
  child.runTurns = 0;
  publish(child, true);
  const run = (async () => {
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
    child.run = null;
    publish(child, true);
    if (s.status !== 'stopped') onDone(child);
  })();
  child.run = run;
  return run;
}

/** Background completion: hand the reply to the caller as a message that wakes it. */
function notifyOwner(child: Child): void {
  child.owner.sendMessage(
    { customType: RESULT_MESSAGE, content: resultText(child), display: true, details: { id: child.snapshot.id, status: child.snapshot.status } },
    { deliverAs: 'followUp', triggerTurn: true },
  );
}

async function stopChild(child: Child): Promise<void> {
  if (child.snapshot.status === 'stopped') return;
  child.snapshot.status = 'stopped';
  child.snapshot.activity = null;
  child.snapshot.endedAt = Date.now();
  publish(child, true);
  await child.session.abort();
  const s = child.snapshot;
  // A stopped background subagent tells its caller once, without starting a turn.
  if (s.background) {
    child.owner.sendMessage({ customType: RESULT_MESSAGE, content: resultText(child), display: true, details: { id: s.id, status: s.status } }, { deliverAs: 'followUp', triggerTurn: false });
  }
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
  void startRun(child, message, notifyOwner);
  return { ok: true, how: 'resumed', child };
}

/** Parameters of `subagent`, as plain JSON Schema (pi validates tool arguments against it). */
const SPAWN_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['prompt'],
  properties: {
    prompt: { type: 'string', minLength: 1, description: 'The whole task. The subagent does not see this conversation: include every fact, path and constraint it needs, and say what its final reply should contain.' },
    description: { type: 'string', maxLength: 200, description: 'A few words shown on the subagent card.' },
    background: { type: 'boolean', description: 'Default true: return the id at once; the final reply arrives later as a message. false: wait for the final reply as this tool\'s result.' },
    model: { type: 'string', description: 'provider/id of the model. Default: yours.' },
    thinking: { type: 'string', enum: THINKING_LEVELS, description: 'Effort. Default: yours.' },
    tools: { type: 'array', items: { type: 'string' }, description: 'Tool names it may use. Default: your active tools.' },
    contextFiles: { type: 'boolean', description: 'Load the project\'s context files (AGENTS.md, CLAUDE.md). Default true.' },
    skills: { type: 'boolean', description: 'Load skills. Default true.' },
    systemPrompt: { type: 'string', description: 'Extra instructions appended to its system prompt.' },
    maxTurns: { type: 'integer', minimum: 1, maximum: 1000, description: 'Stop after this many model turns; the reply is then marked partial and it can be continued.' },
  },
} as const;

const SEND_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'message'],
  properties: {
    id: { type: 'string', description: 'Subagent id.' },
    message: { type: 'string', minLength: 1, description: 'What to tell it. A running subagent reads it after its current step; a finished one continues with its whole history and reports back again.' },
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
    if (level.depth >= level.maxDepth) return;
    const mine = new Set<string>();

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
        ...(params.systemPrompt ? { appendSystemPrompt: [params.systemPrompt] } : {}),
      });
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
      const snapshot: SubagentSnapshot = {
        v: 1,
        id,
        parentId: level.parentId,
        rootSessionId,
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
      const child: Child = { snapshot, session, owner: pi, maxTurns: params.maxTurns ?? null, runTurns: 0, run: null, timer: null, unsubscribe: () => {} };
      child.unsubscribe = session.subscribe((event) => onChildEvent(child, event as unknown as { type: string }));
      children.set(id, child);
      mine.add(id);
      return child;
    }

    pi.registerTool({
      name: SUBAGENT_TOOL,
      label: 'Subagent',
      description: [
        'Start a subagent: a separate agent with a fresh context that works on one task and returns only its final reply.',
        'It does not see this conversation, so the prompt must carry the whole task.',
        'By default it runs in the background: you get its id at once and its final reply later as a message; meanwhile you can keep working, start others, or pass it new information with subagent_send.',
        `At most ${MAX_RUNNING_SUBAGENTS} run at once. Unset options are yours (model, effort, active tools).`,
      ].join(' '),
      parameters: SPAWN_PARAMS as never,
      async execute(toolCallId, raw, signal, _onUpdate, ctx) {
        const params = raw as SpawnParams;
        if (running() >= MAX_RUNNING_SUBAGENTS) throw new Error(`${MAX_RUNNING_SUBAGENTS} subagents are already running; wait for one to finish`);
        const child = await spawn(params, toolCallId, ctx);
        const details = { id: child.snapshot.id, file: child.snapshot.file };
        if (child.snapshot.background) {
          void startRun(child, params.prompt, notifyOwner);
          return textResult(`Started subagent ${child.snapshot.id} in the background. Its final reply will arrive as a message; do not wait or poll for it.`, details);
        }
        // Progress reaches the card through snapshots, not tool updates.
        const abort = () => void stopChild(child);
        signal?.addEventListener('abort', abort, { once: true });
        try {
          await startRun(child, params.prompt, () => {});
        } finally {
          signal?.removeEventListener('abort', abort);
        }
        return textResult(resultText(child), { ...details, file: child.snapshot.file });
      },
    });

    pi.registerTool({
      name: SUBAGENT_SEND_TOOL,
      label: 'Message subagent',
      description: 'Pass a message to a subagent you started: new information, a correction, or a follow-up task. A running one reads it after its current step; a finished one continues with its whole history and its new final reply arrives as a message.',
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
      description: 'Stop a subagent you started. A stopped subagent cannot be continued.',
      parameters: STOP_PARAMS as never,
      async execute(_toolCallId, raw) {
        const { id } = raw as { id: string };
        const child = children.get(id);
        if (!child) throw new Error(`no subagent ${id}`);
        await stopChild(child);
        return textResult(`Stopped subagent ${id}.`, { id });
      },
    });

    // The session's own instance cleans up the whole tree: a disposed subagent session may not
    // report its own shutdown.
    pi.on('session_shutdown', async () => {
      for (const id of level.depth === 0 ? [...children.keys()] : [...mine]) {
        const child = children.get(id);
        if (!child) continue;
        if (child.snapshot.status === 'running') {
          child.snapshot.status = 'stopped';
          await child.session.abort();
        }
        child.unsubscribe();
        child.session.dispose();
        children.delete(id);
      }
      mine.clear();
    });

    if (level.depth > 0) return;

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
        const r = request as { id?: unknown; message?: unknown };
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
