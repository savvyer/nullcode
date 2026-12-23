/**
 * What pi 1.10.0 sends over RPC. Fields nullcode does not read are left open
 * (`[key: string]: unknown`) so a newer pi with extra fields still passes the runtime boundaries.
 */
import type { PromptProgress } from './activity.ts';
import type { ProcessSnapshot } from './processes.ts';
import type { SubagentSnapshot } from './subagents.ts';
import type { Task } from './tasks.ts';

/** pi thinking levels, lowest to highest (`--thinking`, `set_thinking_level`). */
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}

export function messageText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'text' && typeof (block as { text?: unknown }).text === 'string') parts.push((block as { text: string }).text);
  }
  return parts.join('\n');
}

export interface TextContent { type: 'text'; text: string }
/** `data` is base64. */
export interface ImageContent { type: 'image'; data: string; mimeType: string }
/** The picture types nullcode sends as attachments and shows from tool results. */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export interface ThinkingContent { type: 'thinking'; thinking: string; thinkingSignature?: string; redacted?: boolean }
export interface ToolCallContent { type: 'toolCall'; id: string; name: string; arguments: Record<string, unknown> }

/** Token usage of one assistant response (`input` excludes cached tokens). */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; totalFromProvider?: boolean };
}

/** Why an assistant response ended; `pending` only on `message_start`. */
export type StopReason = 'stop' | 'toolUse' | 'length' | 'error' | 'aborted' | 'pending';

export interface UserMessage { role: 'user'; content: string | Array<TextContent | ImageContent>; timestamp?: number }
export interface AssistantMessage {
  role: 'assistant';
  content: Array<TextContent | ThinkingContent | ToolCallContent>;
  api?: string;
  provider?: string;
  model?: string;
  usage?: Usage;
  stopReason: StopReason;
  errorMessage?: string;
  timestamp?: number;
  durationMs?: number;
  thinkingLevel?: ThinkingLevel;
}
export interface ToolResultMessage {
  role: 'toolResult';
  toolCallId: string;
  toolName: string;
  content: Array<TextContent | ImageContent>;
  details?: unknown;
  isError: boolean;
  durationMs?: number;
  timestamp?: number;
  /** Calls the tool made itself (a codemode script), without their output. */
  nestedCalls?: { calls: NestedCall[]; complete: boolean };
}
export interface NestedCall { id: string; name: string; arguments?: Record<string, unknown>; status: 'ok' | 'error' | 'unfinished'; durationMs?: number; error?: string }
/** System prompt record; the transcript skips it. */
export interface SystemMessage { role: 'system'; content: string; sections?: Record<string, string>; toolsAdded?: unknown[] }
/** Output of a user `bash` RPC command kept in context. */
export interface BashExecutionMessage { role: 'bashExecution'; [key: string]: unknown }
export type AgentMessage = UserMessage | AssistantMessage | ToolResultMessage | SystemMessage | BashExecutionMessage | CustomMessage;

/** A message an extension added with `pi.sendMessage` (role `custom`; sent to the model as user content). */
export interface CustomMessage {
  role: 'custom';
  customType: string;
  content: string | Array<TextContent | ImageContent>;
  display: boolean;
  details?: unknown;
  timestamp?: number;
}

/** The model record pi reports in `get_state` and `set_model`. */
export interface PiModel {
  id: string;
  name: string;
  api: string;
  provider: string;
  baseUrl?: string;
  reasoning: boolean;
  input: string[];
  contextWindow: number;
  maxTokens: number;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  [key: string]: unknown;
}

/** `get_state` data. */
export interface PiState {
  model: PiModel | null;
  thinkingLevel: ThinkingLevel;
  isStreaming: boolean;
  isCompacting: boolean;
  steeringMode: 'all' | 'one-at-a-time';
  followUpMode: 'all' | 'one-at-a-time';
  /** Absolute path; the file exists only once the session has a user or assistant message. */
  sessionFile?: string;
  sessionId: string;
  sessionName?: string;
  autoCompactionEnabled: boolean;
  messageCount: number;
  pendingMessageCount: number;
}

/** `steer`: the model gets the message after the current step; `followUp`: once the agent would stop. */
export type QueueMode = 'steer' | 'followUp';
export interface PiQueue { steering: string[]; followUp: string[] }

/** The queue with a message moved to the end of `mode`'s list; null when the other list does not have it. */
export function moveQueued(queue: PiQueue, text: string, mode: QueueMode): PiQueue | null {
  const [from, to] = mode === 'steer' ? (['followUp', 'steering'] as const) : (['steering', 'followUp'] as const);
  const at = queue[from].indexOf(text);
  return at < 0 ? null : { ...queue, [from]: queue[from].toSpliced(at, 1), [to]: [...queue[to], text] };
}

/** The queue with a message dropped from `mode`'s list; null when that list does not have it. */
export function dropQueued(queue: PiQueue, text: string, mode: QueueMode): PiQueue | null {
  const list = mode === 'steer' ? 'steering' : 'followUp';
  const at = queue[list].indexOf(text);
  return at < 0 ? null : { ...queue, [list]: queue[list].toSpliced(at, 1) };
}

/** `get_session_stats` data (the context meter reads `contextUsage`). */
export interface PiSessionStats {
  sessionFile?: string;
  sessionId: string;
  userMessages: number;
  assistantMessages: number;
  toolCalls: number;
  toolResults: number;
  totalMessages: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  cost: number;
  /** `tokens`/`percent` are null right after compaction until the next response. */
  contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
}

/** One entry of `get_commands`. */
export interface PiSlashCommand {
  name: string;
  description?: string;
  source: 'extension' | 'prompt' | 'skill' | string;
  sourceInfo?: { path?: string; source?: string; scope?: string; origin?: string; baseDir?: string };
}

/** Session file header (first line). */
export interface SessionHeader {
  type: 'session';
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  /** Absolute path of the session file this one was forked or cloned from. */
  parentSession?: string;
}

interface EntryBase { id: string; parentId: string | null; timestamp: string }
/** Unknown entry types pass through as `OtherEntry`. */
export type SessionEntry =
  | (EntryBase & { type: 'message'; message: AgentMessage })
  | (EntryBase & { type: 'model_change'; provider: string; modelId: string })
  | (EntryBase & { type: 'thinking_level_change'; thinkingLevel: ThinkingLevel })
  | (EntryBase & { type: 'session_info'; name?: string })
  | (EntryBase & { type: 'compaction'; summary: string; firstKeptEntryId: string; tokensBefore: number; details?: unknown })
  | (EntryBase & { type: 'context_edit'; targetId: string; replacement: unknown })
  | (EntryBase & { type: 'custom'; customType: string; data?: unknown })
  | (EntryBase & { type: 'custom_message'; customType: string; content: string | Array<TextContent | ImageContent>; display: boolean; details?: unknown })
  | (EntryBase & { type: 'label'; targetId?: string; label?: string })
  | OtherEntry;
/** Entry types nullcode does not interpret (`usage`, `branch_summary`, ...). */
export interface OtherEntry extends EntryBase { type: string; [key: string]: unknown }

/** Streaming delta inside `message_update` (pi-ai `AssistantMessageEvent` without `partial`). */
export type AssistantMessageEvent =
  | { type: 'start' }
  | { type: 'text_start' | 'thinking_start'; contentIndex: number }
  | { type: 'text_delta' | 'thinking_delta' | 'toolcall_delta'; contentIndex: number; delta: string }
  | { type: 'text_end'; contentIndex: number; content: string }
  | { type: 'thinking_end'; contentIndex: number; content: string }
  | { type: 'toolcall_start'; contentIndex: number; id: string; toolName: string }
  | { type: 'toolcall_end'; contentIndex: number; toolCall: ToolCallContent }
  | { type: 'done'; reason: StopReason; message: AssistantMessage }
  | { type: 'error'; reason: StopReason; error: AssistantMessage };

/** Dialog and status requests an extension sends; `select`/`confirm`/`input`/`editor` need `turn.respondUi`. */
export interface ExtensionUiRequest {
  type: 'extension_ui_request';
  id: string;
  method: 'notify' | 'select' | 'confirm' | 'input' | 'editor' | 'setStatus' | 'setWidget' | 'setTitle' | 'set_editor_text' | string;
  message?: string;
  title?: string;
  notifyType?: 'info' | 'warning' | 'error';
  options?: unknown;
  [key: string]: unknown;
}

/** Types of every pi record nullcode knows besides command responses (pi 1.10.0 `AgentSessionEvent` and RPC mode). */
export const PI_EVENT_TYPES = [
  'agent_start', 'turn_start', 'message_start', 'message_update', 'message_end', 'turn_end', 'agent_end', 'agent_settled',
  'tool_execution_start', 'tool_execution_update', 'tool_execution_end', 'queue_update', 'thinking_level_changed',
  'session_info_changed', 'entry_appended', 'compaction_start', 'compaction_end', 'auto_retry_start', 'auto_retry_end',
  'summarization_retry_scheduled', 'summarization_retry_attempt_start', 'summarization_retry_finished',
  'bash_execution_update', 'extension_error', 'extension_ui_request',
] as const;

/**
 * Every record pi writes to stdout except command responses. The union is
 * closed: the RPC client wraps a record of another type once as `unknown` (a newer pi), so a
 * `switch (event.type)` narrows. `agent_end.messages` is dropped by the main process before
 * forwarding (`messageCount` instead).
 */
export type PiEvent =
  | { type: 'agent_start' }
  | { type: 'turn_start' }
  | { type: 'message_start'; message: AgentMessage }
  | { type: 'message_update'; usage?: Usage; assistantMessageEvent: AssistantMessageEvent }
  | { type: 'message_end'; message: AgentMessage }
  | { type: 'turn_end'; message: AgentMessage; toolResults: ToolResultMessage[] }
  | { type: 'agent_end'; willRetry: boolean; messageCount?: number }
  | { type: 'agent_settled'; aborted: boolean }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: Record<string, unknown>; parentToolCallId?: string }
  | { type: 'tool_execution_update'; toolCallId: string; toolName: string; partialResult: unknown; parentToolCallId?: string }
  | { type: 'tool_execution_end'; toolCallId: string; toolName: string; result: { content: Array<TextContent | ImageContent>; details?: unknown; structuredContent?: unknown }; isError: boolean; durationMs?: number; parentToolCallId?: string }
  /** The whole queue after a change. A message leaves it right before its `message_start`. */
  | ({ type: 'queue_update' } & PiQueue)
  | { type: 'thinking_level_changed'; level: ThinkingLevel }
  | { type: 'session_info_changed'; name?: string }
  | { type: 'entry_appended'; entry: SessionEntry }
  | { type: 'compaction_start'; reason: 'manual' | 'threshold' | 'overflow' }
  | { type: 'compaction_end'; reason: string; result?: unknown; aborted: boolean; willRetry: boolean; errorMessage?: string }
  | { type: 'auto_retry_start'; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: 'auto_retry_end'; success: boolean; attempt: number; finalError?: string }
  | { type: 'summarization_retry_scheduled'; attempt: number; maxAttempts: number; delayMs: number; errorMessage: string }
  | { type: 'summarization_retry_attempt_start'; source: 'branchSummary' | 'compaction'; reason?: 'manual' | 'threshold' | 'overflow' }
  | { type: 'summarization_retry_finished' }
  | { type: 'bash_execution_update'; id?: string; delta: string }
  | { type: 'extension_error'; extensionPath: string; event: string; error: string }
  | ExtensionUiRequest
  /** Made by the pi host from a subagents-extension notify (src/shared/subagents.ts), not a pi record. */
  | { type: 'subagent'; snapshot: SubagentSnapshot }
  /** Made by the pi host from a tasks-extension notify (src/shared/tasks.ts): the session's list after a change. */
  | { type: 'tasks'; tasks: Task[] }
  /** Made by the pi host from a processes-extension notify (src/shared/processes.ts): every background process of the pi process. */
  | { type: 'processes'; processes: ProcessSnapshot[] }
  /** Made by the pi host from a progress-extension notify (src/shared/activity.ts). */
  | { type: 'progress'; progress: PromptProgress }
  | { type: 'unknown'; record: { type: string; [key: string]: unknown } };
