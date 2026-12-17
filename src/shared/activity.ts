/**
 * What an agent is doing right now, told from pi's events. The renderer runs a tracker for each
 * session, the subagents extension one for each subagent (its snapshots carry the result).
 */
import { isRecord } from './guards.ts';
import type { AssistantMessage, PiEvent, Usage } from './pi-types.ts';

/** Extension event channel (src/shared/extension-rpc.ts) of a `PromptProgress`; the pi host turns it into a `progress` event. */
export const PROGRESS_CHANNEL = 'progress';

/**
 * Size of a request in tokens: pi's estimate, or the server's count when the server also reports
 * how much it has read. `processed` includes `cache`, the part it still had from before.
 */
export interface PromptProgress { total: number; cache?: number; processed?: number }

/**
 * `waiting`: a request is out and nothing came back; `prefill`: the response is open, so the server reads it;
 * `calling`: the model writes a tool call; `running`: tools run; `retrying`: the pause before a retry.
 */
const KINDS = ['waiting', 'prefill', 'thinking', 'writing', 'calling', 'running', 'compacting', 'retrying'] as const;
export interface Activity {
  kind: (typeof KINDS)[number];
  /** ms since epoch. */
  since: number;
  /** `calling`, `running`: the tool's name ('' until the provider sends it). */
  tool?: string;
  /** `running`: how many tools run at once. */
  count?: number;
  /** `calling`, `running` in a subagent's snapshot: the argument that tells what the call is about, clipped. */
  arg?: { key: string; value: string };
  progress?: PromptProgress;
  /** `prefill`: the server lost what it had cached of this chat and reads it again. */
  reread?: boolean;
  /** `retrying`, and `compacting` when its summary request failed. */
  attempt?: number;
  maxAttempts?: number;
}

const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

export function isProgress(v: unknown): v is PromptProgress {
  return isRecord(v) && count(v['total']) && ['cache', 'processed'].every((k) => v[k] === undefined || count(v[k]));
}

export function isActivity(v: unknown): v is Activity {
  if (!isRecord(v) || !(KINDS as readonly unknown[]).includes(v['kind']) || !count(v['since'])) return false;
  const arg = v['arg'];
  return (v['tool'] === undefined || typeof v['tool'] === 'string')
    && ['count', 'attempt', 'maxAttempts'].every((k) => v[k] === undefined || count(v[k]))
    && (arg === undefined || (isRecord(arg) && typeof arg['key'] === 'string' && typeof arg['value'] === 'string'))
    && (v['progress'] === undefined || isProgress(v['progress']))
    && (v['reread'] === undefined || typeof v['reread'] === 'boolean');
}

/** Tokens of the request a response answered. */
export function promptTokens(usage: Usage | undefined): number {
  return usage ? (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0) : 0;
}

/** Below this, rereading is too quick to mention; a local server may need ten seconds for this much. */
const REREAD_MIN_TOKENS = 2048;

/** Whether most of what the previous request had in common with this one was not in the cache. */
export function lostCache(previous: number, total: number, cached: number): boolean {
  const shared = Math.min(previous, total);
  return shared >= REREAD_MIN_TOKENS && cached < shared / 2;
}

export class ActivityTracker {
  /** null: nothing known beyond whether the agent works at all. */
  value: Activity | null = null;
  /** Tokens of the last answered request; 0 when unknown or after a compaction, whose request is new. */
  context = 0;
  readonly #running = new Map<string, { tool: string; since: number }>();

  /** Keeps the start time while the kind and tool stay the same. */
  #set(next: Omit<Activity, 'since'> | null, now: number): void {
    const old = this.value;
    this.value = next && { ...next, since: old && old.kind === next.kind && old.tool === next.tool ? old.since : now };
  }

  #showTools(): void {
    const last = [...this.#running.values()].at(-1);
    this.value = last ? { kind: 'running', ...last, count: this.#running.size } : null;
  }

  /** @returns true when `value` changed. */
  apply(event: PiEvent, now: number): boolean {
    const before = this.value;
    this.#apply(event, now);
    return this.value !== before && JSON.stringify(this.value) !== JSON.stringify(before);
  }

  #apply(event: PiEvent, now: number): void {
    switch (event.type) {
      case 'agent_start':
      case 'turn_start':
        this.#running.clear();
        this.#set({ kind: 'waiting' }, now);
        return;
      case 'progress': {
        const { progress } = event;
        if (this.value?.kind !== 'waiting' && this.value?.kind !== 'prefill') return;
        this.value = progress.processed === undefined
          ? { ...this.value, progress }
          : { kind: 'prefill', since: this.value.since, progress, reread: lostCache(this.context, progress.total, progress.cache ?? 0) };
        return;
      }
      case 'message_start':
        if (event.message.role === 'assistant' && this.value?.kind === 'waiting') this.value = { ...this.value, kind: 'prefill' };
        return;
      case 'message_update': {
        const e = event.assistantMessageEvent;
        if (e.type === 'thinking_start' || e.type === 'thinking_delta') this.#set({ kind: 'thinking' }, now);
        else if (e.type === 'text_start' || e.type === 'text_delta') this.#set({ kind: 'writing' }, now);
        else if (e.type === 'toolcall_start') this.#set({ kind: 'calling', tool: e.toolName || '' }, now);
        return;
      }
      case 'message_end':
        if (event.message.role !== 'assistant') return;
        this.context = promptTokens((event.message as AssistantMessage).usage) || this.context;
        this.value = null;
        return;
      case 'tool_execution_start':
        // A tool that a script of the model's calls (codemode) belongs to the running script.
        if (event.parentToolCallId) return;
        this.#running.set(event.toolCallId, { tool: event.toolName, since: now });
        this.#showTools();
        return;
      case 'tool_execution_end':
        if (this.#running.delete(event.toolCallId)) this.#showTools();
        return;
      case 'compaction_start':
        this.value = { kind: 'compacting', since: now };
        return;
      case 'summarization_retry_scheduled':
        if (this.value?.kind === 'compacting') this.value = { ...this.value, attempt: event.attempt, maxAttempts: event.maxAttempts };
        return;
      case 'compaction_end':
        if (event.result) this.context = 0;
        this.value = null;
        return;
      case 'auto_retry_start':
        this.value = { kind: 'retrying', since: now, attempt: event.attempt, maxAttempts: event.maxAttempts };
        return;
      case 'auto_retry_end':
        if (this.value?.kind === 'retrying') this.value = null;
        return;
      case 'agent_settled':
        this.#running.clear();
        this.value = null;
        return;
      default:
        return;
    }
  }
}
