/**
 * Live pi events carry no entry ids, which "Branch from here" needs, so the app rebuilds the
 * transcript from saved entries once a turn settles.
 *
 * Pure and immutable: unchanged items keep their identity, so the UI re-renders only what changed.
 * Items carry codes and data, not localized strings.
 */
import { StreamingJsonParser } from '@earendil-works/pi-ai/utils/streaming-json';
import { modelRef } from '../../shared/api.ts';
import { blockAttr, splitBlocks } from '../../shared/attachment-blocks.ts';
import type { AppError } from '../../shared/errors.ts';
import { CHECKPOINT_ENTRY, type CheckpointRecord } from '../../shared/checkpoints.ts';
import { lostCache, promptTokens } from '../../shared/activity.ts';
import { BROWSER_ACTIONS } from '../../shared/browser.ts';
import { activeBranch } from '../../shared/fork.ts';
import { failedMcpServers } from '../../shared/mcp.ts';
import { isRecord } from '../../shared/guards.ts';
import { INTERRUPTED_ENTRY } from '../../shared/session-data.ts';
import { IMAGE_MIME_TYPES, messageText, type AssistantMessage, type CustomMessage, type ImageContent, type ExtensionUiRequest, type PiEvent, type PiQueue, type QueueMode, type SessionEntry, type ToolResultMessage, type Usage, type UserMessage } from '../../shared/pi-types.ts';
import { baseOf } from './format.ts';

/** An attachment chip of a user message (parsed from the inline blocks the main process adds). */
export interface Chip { kind: 'file' | 'folder' | 'chat' | 'image' | 'element'; name: string; path: string; /** An element block whose picture travels as one of the message's images. */ picture?: boolean }

/** `at`: when the message was made, epoch ms. */
export interface UserItem { kind: 'user'; id: string; entryId: string | null; at: number | null; text: string; chips: Chip[] }
/** `raw`: the text as pi holds it, attachment blocks included. */
export interface QueuedItem extends UserItem { mode: QueueMode; raw: string }
export interface TextItem { kind: 'text'; id: string; entryId: string | null; at: number | null; text: string; streaming: boolean }
export interface ThinkingItem { kind: 'thinking'; id: string; text: string; live: boolean; durationMs: number | null; startedAt: number | null }
export type ToolStatus = 'pending' | 'running' | 'done' | 'error' | 'cancelled';
export interface ToolItem {
  kind: 'tool';
  id: string;
  toolCallId: string;
  name: string;
  args: Record<string, unknown>;
  status: ToolStatus;
  output: string;
  /** Pictures in the result (a read image, a screenshot), as `data:` URLs. */
  images: string[];
  details: unknown;
  durationMs: number | null;
  startedAt: number | null;
  /** The calls a script (codemode) made, in order; in a rebuilt transcript without their output. */
  nested: ToolItem[];
}
/**
 * A call of the built-in browser. Sessions on disk from before the single `browser` tool have a
 * tool per action (`browser_click` with the action's arguments at the top level).
 */
export function browserCall(name: string, args: Record<string, unknown>): { action: string; args: Record<string, unknown> } | null {
  // Only the former names: an MCP server may have its own `browser_*` tools.
  const old = name.startsWith('browser_') ? name.slice('browser_'.length) : '';
  if ((BROWSER_ACTIONS as readonly string[]).includes(old)) return { action: old, args };
  if (name !== 'browser') return null;
  const inner = args['args'];
  return { action: typeof args['action'] === 'string' ? args['action'] : '', args: isRecord(inner) ? inner : {} };
}

export interface CompactionItem { kind: 'compaction'; id: string; reason: string | null; tokensBefore: number | null; tokensAfter: number | null; summary: string }
/** Service lines; the UI maps `code` to localized text. */
export type NoticeCode = 'aborted' | 'length' | 'empty' | 'compaction-failed' | 'model-change' | 'effort-change' | 'ext-notify' | 'ext-error' | 'cache-lost';
export interface NoticeItem { kind: 'notice'; id: string; code: NoticeCode; tone: 'info' | 'warning' | 'error'; data: Record<string, string | number | null> }
export interface ErrorItem { kind: 'error'; id: string; error: AppError }
/** A message an extension showed (`custom_message` with `display`); features render it by `customType`. */
export interface CustomItem { kind: 'custom'; id: string; customType: string; text: string; details: unknown }
/** An extension dialog (`select`, `confirm`, `input`, `editor`) waiting for `turn.respondUi`. */
export interface ExtUiItem { kind: 'ext-ui'; id: string; request: ExtensionUiRequest; answer: { value?: string; confirmed?: boolean; cancelled?: boolean } | null }

export type Item = UserItem | TextItem | ThinkingItem | ToolItem | CompactionItem | NoticeItem | ErrorItem | ExtUiItem | CustomItem;

/** `cached`: the provider has reported cached tokens in this chat (some never do). */
interface AnsweredRequest { tokens: number; cached: boolean }

export interface Transcript {
  items: Item[];
  /** Streaming assistant message: content index → item id. */
  blocks: Record<number, string> | null;
  /**
   * Arguments of the tool calls the model is still writing, by item id. Parsers are mutable so a
   * stream costs time linear in its length: fold only the latest transcript while it streams.
   */
  argStreams: Record<string, StreamingJsonParser> | null;
  /** Number of items before the latest reply, to take out one that failed and is tried again. */
  replyAt: number;
  /** Timestamp of the streaming assistant message (keys thinking durations, dates its text). */
  messageTs: number | null;
  streaming: boolean;
  /** Provider usage (total tokens) reported so far for the response that is streaming; may be partial. */
  live: number | null;
  /**
   * Context size the model saw in the latest completed request (its total tokens), or the
   * estimate after a compaction; null when unknown (no response yet, or compacted without an
   * estimate). See `contextTokens`.
   */
  ctx: number | null;
  /** Estimated context after each compaction seen live, by its summary, kept across rebuilds (entries do not store it). */
  compactedTo: Record<string, number>;
  /** The last answered request, to notice one whose cache was lost; null at the start and after a compaction. */
  request: AnsweredRequest | null;
  /** The models that answered since one was picked, the last one last: others than the picked one stood in for it. */
  answeredBy: readonly string[];
  /** Thinking durations by `<message timestamp>:<content index>`, kept across rebuilds (entries do not store them). */
  thinkDur: Record<string, number>;
  /** Messages the model has not got yet, in delivery order; each becomes an item when it does. */
  queued: QueuedItem[];
  seq: number;
}

export function emptyTranscript(): Transcript {
  return { items: [], blocks: null, argStreams: null, replyAt: 0, messageTs: null, streaming: false, live: null, ctx: null, compactedTo: {}, request: null, answeredBy: [], thinkDur: {}, queued: [], seq: 0 };
}

/** The typed text of a user message and its attachments (src/shared/attachment-blocks.ts); the text names its commands itself. */
export function parseUserText(text: string): { chips: Chip[]; text: string } {
  const chips: Chip[] = [];
  const { blocks, rest } = splitBlocks(text);
  for (const { tag, attrs, body } of blocks) {
    if (tag === 'command') continue;
    if (tag === 'chat') chips.push({ kind: 'chat', name: blockAttr(attrs, 'title') || blockAttr(attrs, 'session'), path: blockAttr(attrs, 'session') });
    else if (tag === 'element') chips.push({ kind: 'element', name: blockAttr(attrs, 'name'), path: blockAttr(attrs, 'url'), picture: blockAttr(attrs, 'picture') === '1' });
    else {
      const full = blockAttr(attrs, 'name');
      const folder = /[/\\]$/.test(full);
      const name = baseOf(full);
      chips.push({ kind: folder ? 'folder' : body === '' ? 'image' : 'file', name: folder && !name.endsWith('/') ? `${name}/` : name, path: full });
    }
  }
  return { chips, text: rest };
}

const contentOf = (value: unknown): unknown => (value && typeof value === 'object' ? (value as { content?: unknown }).content : undefined);

/** Text of a tool result or partial result (`{content: [...]}`, a string, or anything else). */
export function resultText(value: unknown): string {
  return typeof value === 'string' ? value : messageText(contentOf(value));
}

/** Only raster types and base64 data (MIME line breaks allowed): the URL can then be nothing but a picture. */
function pictureUrl(c: unknown): string | null {
  const { type, mimeType, data } = (c ?? {}) as Partial<ImageContent>;
  if (type !== 'image' || !(IMAGE_MIME_TYPES as readonly unknown[]).includes(mimeType) || typeof data !== 'string') return null;
  const base64 = data.replace(/[\t\n\r ]+/g, '');
  return /^[A-Za-z0-9+/]+={0,2}$/.test(base64) ? `data:${mimeType};base64,${base64}` : null;
}

/** Pictures of a tool result or partial result, as `data:` URLs. */
export function resultImages(value: unknown): string[] {
  const content = contentOf(value);
  return Array.isArray(content) ? content.map(pictureUrl).filter((u) => u !== null) : [];
}

function userItem(id: string, entryId: string | null, message: UserMessage, at: number | null): UserItem {
  const parsed = parseUserText(messageText(message.content));
  const images = Array.isArray(message.content) ? message.content.filter((c) => c.type === 'image').length : 0;
  const imageChips = parsed.chips.filter((c) => c.kind === 'image' || c.picture).length;
  for (let i = imageChips; i < images; i++) parsed.chips.push({ kind: 'image', name: `image ${i + 1}`, path: '' });
  return { kind: 'user', id, entryId, at, text: parsed.text, chips: parsed.chips };
}

/** Queued texts going back to the composer, above what the user already typed. */
export const withQueued = (texts: string[], draft: string): string => [...texts, draft].filter((text) => text.trim()).join('\n\n');

export function queuedItems({ steering, followUp }: PiQueue): QueuedItem[] {
  const items = (texts: readonly string[], mode: QueueMode) => texts.map((raw, i): QueuedItem => ({ ...userItem(`q:${mode}:${i}`, null, { role: 'user', content: raw }, null), mode, raw }));
  return [...items(steering, 'steer'), ...items(followUp, 'followUp')];
}

export const toolItem = (toolCallId: string, name: string, args: Record<string, unknown>): ToolItem => ({
  kind: 'tool',
  id: `t:${toolCallId}`,
  toolCallId,
  name,
  args,
  status: 'pending',
  output: '',
  images: [],
  details: undefined,
  durationMs: null,
  startedAt: null,
  nested: [],
});

/** The lines a finished `write` changed, as the checkpoints extension counted them; undefined for other calls and in sessions of nullcode 0.12 and older. */
export function writtenLines(t: ToolItem): CheckpointRecord['lines'] {
  return (t.details as { checkpoint?: Pick<CheckpointRecord, 'lines'> } | undefined)?.checkpoint?.lines;
}

/** @param checkpoints By call id: saved entries have no details of a script's calls. */
function withResult(item: ToolItem, result: ToolResultMessage, checkpoints?: ReadonlyMap<string, unknown>): ToolItem {
  const nested = result.nestedCalls?.calls.map((c): ToolItem => {
    const seen = item.nested.find((n) => n.toolCallId === c.id);
    const status = c.status === 'ok' ? 'done' : c.status === 'error' ? 'error' : 'cancelled';
    return { ...(seen ?? { ...toolItem(c.id, c.name, c.arguments ?? {}), output: c.error ?? '', ...(checkpoints?.has(c.id) ? { details: { checkpoint: checkpoints.get(c.id) } } : {}) }), status, durationMs: c.durationMs ?? null };
  });
  return { ...item, ...(nested ? { nested } : {}), status: result.isError ? 'error' : 'done', output: messageText(result.content), images: resultImages(result), details: result.details, durationMs: result.durationMs ?? item.durationMs };
}

const unfinished = (i: ToolItem) => i.status === 'pending' || i.status === 'running';

/**
 * Tokens a response's usage accounts for: the provider total, else the sum of its parts (pi's
 * `calculateContextTokens`).
 */
export function usageTokens(usage: Usage | undefined): number {
  if (!usage) return 0;
  return usage.totalTokens || promptTokens(usage) + (usage.output || 0);
}

/** The reply was cut off, so its tool calls never run. */
const broken = (message: AssistantMessage) => message.stopReason === 'error' || message.stopReason === 'aborted';

/** Context tokens of a finished assistant message, or null when its usage does not count (pi skips errors and aborts). */
function contextOf(message: AssistantMessage): number | null {
  if (broken(message)) return null;
  const tokens = usageTokens(message.usage);
  return tokens > 0 ? tokens : null;
}

/**
 * The context meter value: the latest known context size (`Transcript.ctx`, else pi's
 * `contextUsage.tokens` from the session stats), and while a response streams the larger of that
 * and the live usage, so a partial count never makes the meter drop.
 * @param statsTokens `get_session_stats().contextUsage.tokens` (null after a compaction until the next response).
 */
export function contextTokens(t: Pick<Transcript, 'streaming' | 'live' | 'ctx'>, statsTokens: number | null | undefined): number {
  const known = t.ctx ?? statsTokens ?? 0;
  return t.streaming ? Math.max(known, t.live ?? 0) : known;
}

const thinkKey = (message: AssistantMessage, index: number) => (message.timestamp !== undefined ? `${message.timestamp}:${index}` : null);

/** When an entry's message was made: its own time, as the live events report it, else the time pi saved it. */
function entryTime(entry: SessionEntry, message: UserMessage | AssistantMessage): number | null {
  const at = message.timestamp ?? Date.parse(entry.timestamp);
  return Number.isFinite(at) ? at : null;
}

/** Items of an assistant message; `idOf(index)` names text and thinking items. */
function assistantItems(message: AssistantMessage, idOf: (index: number) => string, entryId: string | null, at: number | null, thinkDur: Record<string, number>): Item[] {
  const out: Item[] = [];
  message.content.forEach((block, index) => {
    if (block.type === 'text') {
      if (block.text) out.push({ kind: 'text', id: idOf(index), entryId, at, text: block.text, streaming: false });
    } else if (block.type === 'thinking') {
      if (block.thinking || block.redacted) {
        const key = thinkKey(message, index);
        out.push({ kind: 'thinking', id: idOf(index), text: block.thinking, live: false, durationMs: (key !== null ? thinkDur[key] : undefined) ?? null, startedAt: null });
      }
    } else if (block.type === 'toolCall') {
      out.push(toolItem(block.id, block.name, block.arguments ?? {}));
    }
  });
  return out;
}

/** Compares a response's request with the one before it: the request to remember, and the tokens read again for nothing. */
function nextRequest(prev: AnsweredRequest | null, message: AssistantMessage): { request: AnsweredRequest | null; reread: number | null } {
  const tokens = promptTokens(message.usage);
  if (tokens === 0) return { request: prev, reread: null };
  const hit = message.usage!.cacheRead || 0;
  const cached = (prev?.cached ?? false) || hit + (message.usage!.cacheWrite || 0) > 0;
  return { request: { tokens, cached }, reread: prev && cached && lostCache(prev.tokens, tokens, hit) ? Math.min(prev.tokens, tokens) - hit : null };
}

function withAnswerer(models: readonly string[], m: AssistantMessage): readonly string[] {
  if (m.stopReason === 'error' || !m.provider || !m.model) return models;
  const ref = modelRef(m.provider, m.model);
  return models.at(-1) === ref ? models : [...models.filter((x) => x !== ref), ref];
}

const cacheNotice = (id: string, tokens: number): NoticeItem => ({ kind: 'notice', id, code: 'cache-lost', tone: 'info', data: { tokens } });
/** By the saved message, so a rebuild gives the same notice. */
const cacheNotices = new WeakMap<AssistantMessage, NoticeItem>();

function endItems(message: AssistantMessage, id: string): Item[] {
  if (message.stopReason === 'error') {
    const text = message.errorMessage ?? 'provider error';
    return [{ kind: 'error', id, error: /^40[13]\b/.test(text) ? { code: 'provider-auth', message: text, detail: { provider: message.provider ?? null } } : { code: 'provider-error', message: text } }];
  }
  if (message.stopReason === 'aborted') return [{ kind: 'notice', id, code: 'aborted', tone: 'info', data: {} }];
  if (message.stopReason === 'length') return [{ kind: 'notice', id, code: 'length', tone: 'warning', data: {} }];
  if (message.stopReason === 'stop' && !message.content.some((b) => b.type === 'toolCall' || (b.type === 'text' && b.text.trim()))) return [{ kind: 'notice', id, code: 'empty', tone: 'warning', data: {} }];
  return [];
}

/**
 * Items an entry produced in an earlier rebuild, with what they depended on besides the entry:
 * whether a user message came before it, and what it looked up: thinking durations, the size after a compaction.
 */
interface BuiltEntry { sawUser: boolean; lookups: Array<number | undefined>; items: Item[] }
const builtEntries = new WeakMap<SessionEntry, BuiltEntry>();
/** Tool items joined with a result, by result message: reused while the call item is the same object. */
const joinedTools = new WeakMap<ToolResultMessage, { call: ToolItem; joined: ToolItem }>();
/** Tool items without a result, by call item: how the rebuild shows them. */
const openTools: Record<'cancelled' | 'running', WeakMap<ToolItem, ToolItem>> = { cancelled: new WeakMap(), running: new WeakMap() };

/** Items of one entry (empty for entries the transcript skips and for tool results). */
function entryItems(entry: SessionEntry, sawUser: boolean, thinkDur: Record<string, number>, compactedTo: Record<string, number>): Item[] {
  const message = entry.type === 'message' ? (entry as Extract<SessionEntry, { type: 'message' }>).message : null;
  const compaction = entry.type === 'compaction' ? (entry as Extract<SessionEntry, { type: 'compaction' }>) : null;
  const lookups: Array<number | undefined> = compaction ? [compactedTo[compaction.summary]] : [];
  if (message?.role === 'assistant') {
    message.content.forEach((b, i) => {
      const key = b.type === 'thinking' ? thinkKey(message, i) : null;
      if (b.type === 'thinking') lookups.push(key !== null ? thinkDur[key] : undefined);
    });
  }
  const known = builtEntries.get(entry);
  if (known && known.sawUser === sawUser && known.lookups.length === lookups.length && known.lookups.every((n, i) => n === lookups[i])) return known.items;
  let items: Item[] = [];
  if (message?.role === 'user') items = [userItem(`e:${entry.id}`, entry.id, message, entryTime(entry, message))];
  else if (message?.role === 'assistant') items = [...assistantItems(message, (i) => `e:${entry.id}:${i}`, entry.id, entryTime(entry, message), thinkDur), ...endItems(message, `e:${entry.id}:end`)];
  else if (compaction) {
    items = [{ kind: 'compaction', id: `e:${entry.id}`, reason: null, tokensBefore: compaction.tokensBefore ?? null, tokensAfter: lookups[0] ?? null, summary: compaction.summary ?? '' }];
  } else if (entry.type === 'custom' && entry['customType'] === INTERRUPTED_ENTRY) {
    items = [{ kind: 'notice', id: `e:${entry.id}`, code: 'aborted', tone: 'info', data: {} }];
  } else if (entry.type === 'custom_message') {
    const c = entry as Extract<SessionEntry, { type: 'custom_message' }>;
    if (c.display) items = [{ kind: 'custom', id: `e:${entry.id}`, customType: c.customType, text: messageText(c.content), details: c.details }];
  } else if (sawUser && entry.type === 'model_change') {
    items = [{ kind: 'notice', id: `e:${entry.id}`, code: 'model-change', tone: 'info', data: { model: String((entry as Extract<SessionEntry, { type: 'model_change' }>).modelId) } }];
  } else if (sawUser && entry.type === 'thinking_level_change') {
    items = [{ kind: 'notice', id: `e:${entry.id}`, code: 'effort-change', tone: 'info', data: { level: String((entry as Extract<SessionEntry, { type: 'thinking_level_change' }>).thinkingLevel) } }];
  }
  builtEntries.set(entry, { sawUser, lookups, items });
  return items;
}

/**
 * Builds the transcript of a saved session. Entries built before (the same objects, as
 * `appendEntries` keeps them) give back their previous item objects, so a rebuild after a turn
 * creates items only for new entries and for tool calls whose result arrived.
 * @param prev Previous transcript of the same session (keeps thinking durations and the compaction estimates).
 * @param working The agent is in the middle of a turn: the calls of its last message without a result still run.
 */
export function fromEntries(entries: SessionEntry[], leafId: string | null, prev?: Transcript, working = false): Transcript {
  const thinkDur = prev?.thinkDur ?? {};
  const compactedTo = prev?.compactedTo ?? {};
  const items: Item[] = [];
  const tools = new Map<string, number>();
  const checkpoints = new Map<string, unknown>();
  let sawUser = false;
  let request: AnsweredRequest | null = null;
  let answeredBy: readonly string[] = [];
  let lastAssistant: AssistantMessage | null = null;
  let ctx: number | null = null;
  /** The items of a failed reply, while only another try may follow it. */
  let failed: { from: number; to: number } | null = null;
  let model = '';
  let effort = '';
  const drop = (reply: { from: number; to: number }) => {
    for (const item of items.splice(reply.from, reply.to - reply.from)) if (item.kind === 'tool') tools.delete(item.toolCallId);
  };
  for (const entry of activeBranch(entries, leafId)) {
    const message = entry.type === 'message' ? (entry as Extract<SessionEntry, { type: 'message' }>).message : null;
    if (entry.type === 'custom' && 'customType' in entry && entry.customType === CHECKPOINT_ENTRY) {
      const record = entry.data as CheckpointRecord;
      checkpoints.set(record.toolCallId, record);
    }
    if (message?.role === 'toolResult') {
      const at = tools.get(message.toolCallId);
      if (at === undefined) continue;
      const call = items[at] as ToolItem;
      let join = joinedTools.get(message);
      if (!join || join.call !== call) {
        // What the script's calls returned is not in the entries, but was seen live.
        const live = message.nestedCalls ? prev?.items.findLast((i): i is ToolItem => i.kind === 'tool' && i.toolCallId === message.toolCallId) : undefined;
        joinedTools.set(message, (join = { call, joined: withResult(live ? { ...call, nested: live.nested } : call, message, checkpoints) }));
      }
      items[at] = join.joined;
      continue;
    }
    // A branch sets again what its parent had: an entry that changes nothing is no news.
    if (entry.type === 'model_change') {
      answeredBy = [];
      const next = `${entry['provider']}/${entry['modelId']}`;
      if (next === model) continue;
      model = next;
    } else if (entry.type === 'thinking_level_change') {
      if (entry['thinkingLevel'] === effort) continue;
      effort = String(entry['thinkingLevel']);
    }
    if (message?.role === 'assistant') {
      // What came after it, a compaction for one, stays.
      if (failed) drop(failed);
      failed = message.stopReason === 'error' ? { from: items.length, to: items.length } : null;
      const tokens = contextOf(message);
      if (tokens !== null) ctx = tokens;
    } else if (entry.type === 'compaction') {
      request = null;
      ctx = compactedTo[(entry as Extract<SessionEntry, { type: 'compaction' }>).summary] ?? null;
    }
    for (const item of entryItems(entry, sawUser, thinkDur, compactedTo)) {
      if (item.kind === 'tool') tools.set(item.toolCallId, items.length);
      items.push(item);
      // The result of a background task begins a turn, as a message of the user's does.
      if (item.kind === 'custom') failed = null;
    }
    if (message?.role === 'user') {
      sawUser = true;
      failed = null;
    }
    if (message?.role !== 'assistant') continue;
    lastAssistant = message;
    answeredBy = withAnswerer(answeredBy, message);
    const next = nextRequest(request, message);
    request = next.request;
    if (next.reread !== null) {
      let notice = cacheNotices.get(message);
      if (!notice) cacheNotices.set(message, (notice = cacheNotice(`e:${entry.id}:cache`, next.reread)));
      items.push(notice);
    }
    if (failed) failed.to = items.length;
  }
  // The agent tries again by itself; an error that ends the turn stays.
  if (working && failed) drop(failed);
  const running = new Set(working && lastAssistant && !broken(lastAssistant) ? lastAssistant.content.flatMap((b) => (b.type === 'toolCall' ? [b.id] : [])) : []);
  for (const at of tools.values()) {
    const item = items[at] as ToolItem;
    if (!unfinished(item)) continue;
    const status = running.has(item.toolCallId) ? 'running' : 'cancelled';
    let shown = openTools[status].get(item);
    if (!shown) openTools[status].set(item, (shown = { ...item, status }));
    items[at] = shown;
  }
  if (prev) keepLocal(items, prev.items);
  return {
    items,
    blocks: null,
    argStreams: null,
    replyAt: items.length,
    messageTs: null,
    streaming: working,
    live: null,
    ctx,
    compactedTo,
    request,
    answeredBy,
    thinkDur,
    queued: prev?.queued ?? [],
    seq: prev?.seq ?? 0,
  };
}

/** Items the session's entries do not have, which would be gone with the rebuild after the turn. */
const isLocal = (i: Item): boolean => (i.kind === 'notice' && (i.code === 'ext-notify' || i.code === 'ext-error' || i.code === 'compaction-failed')) || i.kind === 'ext-ui';

/** Puts the local items of the previous transcript back where they stood among the others. */
function keepLocal(items: Item[], prev: readonly Item[]): void {
  let before = 0;
  let kept = 0;
  for (const i of prev) {
    if (!isLocal(i)) before++;
    // pi waits no longer for a dialog that is still open when the turn is over.
    else if (i.kind !== 'ext-ui' || i.answer) items.splice(Math.min(before + kept++, items.length), 0, i);
  }
}

/** For a branch, which begins with its parent's transcript but not with what happened to it. */
export const withoutLocal = (t: Transcript): Transcript => ({ ...t, items: t.items.filter((i) => !isLocal(i)) });

/** Session entries the renderer holds for incremental rebuilds (`sessions.entries` with `since`). */
export interface EntryLog { entries: SessionEntry[]; leafId: string | null }

/** `delta`: the `sessions.entries` result with `since` = the last known id; entries already known are skipped. */
export function appendEntries(log: EntryLog, delta: EntryLog): EntryLog {
  if (delta.entries.length === 0) return { entries: log.entries, leafId: delta.leafId };
  const known = new Set(log.entries.map((e) => e.id));
  return { entries: [...log.entries, ...delta.entries.filter((e) => !known.has(e.id))], leafId: delta.leafId };
}

/** Whether the entries already have an extension's message. pi stamps the message first, so an older entry is another message of the same task. */
export function hasMessage(log: EntryLog | null, message: CustomMessage): boolean {
  const idOf = (details: unknown) => (isRecord(details) ? details['id'] : undefined);
  return log?.entries.some((entry) => {
    if (entry.type !== 'custom_message') return false;
    const e = entry as Extract<SessionEntry, { type: 'custom_message' }>;
    return e.customType === message.customType && idOf(e.details) === idOf(message.details) && Date.parse(e.timestamp) >= (message.timestamp ?? Infinity);
  }) ?? false;
}

/** Id to pass as `since`; null when the log is empty (fetch everything). */
export function lastEntryId(log: EntryLog | null): string | null {
  return log?.entries[log.entries.length - 1]?.id ?? null;
}

/**
 * A transcript being changed by one fold: one copy of the item array, changed in place. Item
 * objects are never mutated (rows compare them by identity); a changed item is a new object.
 * Live items are at the end, so lookups search from the end.
 */
class Fold {
  readonly t: Transcript;
  changed = false;
  /** Tool items whose arguments grew in this batch: they get new `args` once, at its end. */
  readonly streamedArgs = new Set<string>();
  constructor(src: Transcript) {
    this.t = { ...src, items: src.items.slice() };
  }
  get items(): Item[] {
    return this.t.items;
  }
  set<K extends Exclude<keyof Transcript, 'items'>>(key: K, value: Transcript[K]): void {
    if (this.t[key] === value) return;
    this.t[key] = value;
    this.changed = true;
  }
  /** Takes out the items from `at` on, except those that are not of the reply. */
  cut(at: number): void {
    const kept = this.items.splice(at).filter((i) => isLocal(i) || i.kind === 'custom');
    this.items.push(...kept);
    this.changed = true;
  }
  dropMcpNotice(): void {
    const at = this.items.findLastIndex((i) => i.kind === 'notice' && i.code === 'ext-notify' && failedMcpServers(String(i.data['message'])).length > 0);
    if (at < 0) return;
    this.items.splice(at, 1);
    if (at < this.t.replyAt) this.set('replyAt', this.t.replyAt - 1);
    this.changed = true;
  }
  nextId(): string {
    this.set('seq', this.t.seq + 1);
    return `l:${this.t.seq}`;
  }
  push(...items: Item[]): void {
    if (items.length === 0) return;
    this.items.push(...items);
    this.changed = true;
  }
  add(make: (id: string) => Item): void {
    this.push(make(this.nextId()));
  }
  indexOf(id: string): number {
    for (let i = this.items.length - 1; i >= 0; i--) if (this.items[i]!.id === id) return i;
    return -1;
  }
  update<I extends Item>(id: string, fn: (item: I) => I): void {
    const at = this.indexOf(id);
    if (at < 0) return;
    const next = fn(this.items[at] as I);
    if (next === this.items[at]) return;
    this.items[at] = next;
    this.changed = true;
  }
  /** Ensures the streaming block item of a content index exists; returns its id. */
  block(index: number, make: (id: string) => Item): string {
    const known = this.t.blocks?.[index];
    if (known && this.indexOf(known) >= 0) return known;
    const id = this.nextId();
    this.set('blocks', { ...(this.t.blocks ?? {}), [index]: id });
    this.push(make(id));
    return id;
  }
  cancelTools(): void {
    const cancel = (t: ToolItem): ToolItem => ({ ...t, ...(unfinished(t) ? { status: 'cancelled' } : {}), nested: t.nested.map((n) => (unfinished(n) ? cancel(n) : n)) });
    for (const i of this.items) if (i.kind === 'tool' && (unfinished(i) || i.nested.some(unfinished))) this.update<ToolItem>(i.id, cancel);
  }
  /** Gives the tool item of a content block the id of its call, which some providers send only after the first piece. */
  nameCall(index: number, toolCallId: string): void {
    const known = this.t.blocks?.[index];
    const id = `t:${toolCallId}`;
    if (!known?.startsWith(`t:${UNNAMED}`) || this.indexOf(id) >= 0) return;
    this.endArgStream(known);
    this.update<ToolItem>(known, (i) => ({ ...i, id, toolCallId }));
    this.set('blocks', { ...this.t.blocks, [index]: id });
  }
  /** Updates the tool item of a call, creating it first when no event announced it; a call made by a script (`parent`) is in the script's item. */
  tool(toolCallId: string, name: string, fn: (item: ToolItem) => ToolItem, parent?: string): void {
    if (parent !== undefined) {
      // pi names a nested call after its caller, `<caller>/<n>`: the model's own call is at the root.
      const root = this.items.findLast((i) => i.kind === 'tool' && (i.toolCallId === parent || parent.startsWith(`${i.toolCallId}/`)));
      if (!root) return;
      this.update<ToolItem>(root.id, (i) => {
        const known = i.nested.some((n) => n.toolCallId === toolCallId);
        return { ...i, nested: known ? i.nested.map((n) => (n.toolCallId === toolCallId ? fn(n) : n)) : [...i.nested, fn(toolItem(toolCallId, name, {}))] };
      });
      return;
    }
    if (this.indexOf(`t:${toolCallId}`) < 0) this.push(toolItem(toolCallId, name, {}));
    this.update<ToolItem>(`t:${toolCallId}`, fn);
  }
  showStreamedArgs(): void {
    for (const id of this.streamedArgs) {
      const args = this.t.argStreams?.[id]?.snapshot();
      if (isRecord(args)) this.update<ToolItem>(id, (i) => (i.status === 'pending' && i.args !== args ? { ...i, args } : i));
    }
  }
  endArgStream(id: string): void {
    const streams = this.t.argStreams;
    if (!streams?.[id]) return;
    const { [id]: _, ...rest } = streams;
    this.set('argStreams', rest);
  }
}

/** Prefix in place of the id of a call whose id has not arrived. */
const UNNAMED = 'unnamed:';

const newText = (at: number | null) => (id: string): TextItem => ({ kind: 'text', id, entryId: null, at, text: '', streaming: true });
const newThinking = (now: number) => (id: string): ThinkingItem => ({ kind: 'thinking', id, text: '', live: true, durationMs: null, startedAt: now });

function foldDelta(f: Fold, e: Extract<PiEvent, { type: 'message_update' }>, now: number): void {
  const tokens = usageTokens(e.usage);
  if (tokens > 0) f.set('live', tokens);
  const ev = e.assistantMessageEvent;
  switch (ev.type) {
    case 'text_start':
      f.block(ev.contentIndex, newText(f.t.messageTs ?? now));
      return;
    case 'text_delta': {
      const id = f.block(ev.contentIndex, newText(f.t.messageTs ?? now));
      if (ev.delta) f.update<TextItem>(id, (i) => ({ ...i, text: i.text + ev.delta }));
      return;
    }
    case 'text_end': {
      const id = f.block(ev.contentIndex, newText(f.t.messageTs ?? now));
      f.update<TextItem>(id, (i) => ({ ...i, text: ev.content ?? i.text }));
      return;
    }
    case 'thinking_start':
      f.block(ev.contentIndex, newThinking(now));
      return;
    case 'thinking_delta': {
      const id = f.block(ev.contentIndex, newThinking(now));
      if (ev.delta) f.update<ThinkingItem>(id, (i) => ({ ...i, text: i.text + ev.delta }));
      return;
    }
    case 'thinking_end': {
      const id = f.block(ev.contentIndex, newThinking(now));
      let durationMs = 0;
      f.update<ThinkingItem>(id, (i) => {
        durationMs = i.startedAt !== null ? now - i.startedAt : 0;
        return { ...i, text: ev.content ?? i.text, live: false, durationMs };
      });
      if (f.t.messageTs !== null) f.set('thinkDur', { ...f.t.thinkDur, [`${f.t.messageTs}:${ev.contentIndex}`]: durationMs });
      return;
    }
    case 'toolcall_start': {
      const callId = ev.id || `${UNNAMED}${f.nextId()}`;
      if (f.indexOf(`t:${callId}`) < 0) f.push(toolItem(callId, ev.toolName || '', {}));
      f.set('blocks', { ...(f.t.blocks ?? {}), [ev.contentIndex]: `t:${callId}` });
      f.set('argStreams', { ...(f.t.argStreams ?? {}), [`t:${callId}`]: new StreamingJsonParser() });
      return;
    }
    case 'toolcall_end': {
      const call = ev.toolCall;
      if (!call) return;
      f.nameCall(ev.contentIndex, call.id);
      f.endArgStream(`t:${call.id}`);
      f.tool(call.id, call.name, (i) => ({ ...i, name: call.name, args: call.arguments ?? {} }));
      return;
    }
    case 'toolcall_delta': {
      const id = f.t.blocks?.[ev.contentIndex];
      const stream = id ? f.t.argStreams?.[id] : undefined;
      if (!id || !stream || !ev.delta) return;
      stream.append(ev.delta);
      f.streamedArgs.add(id);
      return;
    }
    case 'start':
    case 'done':
    case 'error':
      return;
  }
}

function fold(f: Fold, event: PiEvent, now: number): void {
  switch (event.type) {
    case 'agent_start':
      f.set('streaming', true);
      return;
    case 'message_start': {
      const message = event.message;
      if (message.role === 'user') {
        f.set('streaming', true);
        f.add((id) => userItem(id, null, message, message.timestamp ?? now));
      } else if (message.role === 'assistant') {
        f.set('blocks', {});
        f.set('replyAt', f.items.length);
        f.set('messageTs', message.timestamp ?? null);
        f.set('streaming', true);
        f.set('live', null);
      }
      return;
    }
    case 'queue_update':
      f.set('queued', queuedItems(event));
      return;
    case 'message_update':
      foldDelta(f, event, now);
      return;
    case 'message_end': {
      const message = event.message;
      if (message.role === 'toolResult') {
        f.update<ToolItem>(`t:${message.toolCallId}`, (i) => (i.status === 'done' || i.status === 'error' ? i : withResult(i, message)));
        return;
      }
      if (message.role === 'custom') {
        if (message.display) f.add((id) => ({ kind: 'custom', id, customType: message.customType, text: messageText(message.content), details: message.details }));
        return;
      }
      if (message.role !== 'assistant') return;
      const blocks = f.t.blocks ?? {};
      message.content.forEach((block, index) => {
        if (block.type === 'toolCall') {
          f.nameCall(index, block.id);
          f.tool(block.id, block.name, (i) => ({ ...i, name: block.name, args: block.arguments ?? i.args }));
          return;
        }
        const known = blocks[index];
        const live = known !== undefined && f.indexOf(known) >= 0 ? known : null;
        if (block.type === 'text') {
          if (live) f.update<TextItem>(live, (i) => ({ ...i, text: block.text, streaming: false }));
          else if (block.text) f.add((id) => ({ kind: 'text', id, entryId: null, at: message.timestamp ?? now, text: block.text, streaming: false }));
        } else if (block.type === 'thinking') {
          if (live) f.update<ThinkingItem>(live, (i) => ({ ...i, text: block.thinking, live: false, durationMs: i.durationMs ?? (i.startedAt !== null ? now - i.startedAt : null) }));
          else if (block.thinking) f.add((id) => ({ kind: 'thinking', id, text: block.thinking, live: false, durationMs: null, startedAt: null }));
        }
      });
      // The calls of a failed or stopped reply never run, though the turn may go on with a retry.
      if (broken(message)) f.cancelTools();
      f.set('blocks', null);
      f.set('argStreams', null);
      f.set('messageTs', null);
      f.set('live', null);
      f.set('ctx', contextOf(message) ?? f.t.ctx);
      const end = endItems(message, `l:${f.t.seq + 1}`);
      if (end.length) {
        f.nextId();
        f.push(...end);
      }
      const { request, reread } = nextRequest(f.t.request, message);
      f.set('request', request);
      f.set('answeredBy', withAnswerer(f.t.answeredBy, message));
      if (reread !== null) f.add((id) => cacheNotice(id, reread));
      return;
    }
    case 'tool_execution_start':
      f.tool(event.toolCallId, event.toolName, (i) => ({ ...i, name: event.toolName, args: Object.keys(i.args).length ? i.args : event.args ?? {}, status: 'running', startedAt: now }), event.parentToolCallId);
      return;
    case 'tool_execution_update': {
      const output = resultText(event.partialResult);
      const images = resultImages(event.partialResult);
      f.tool(event.toolCallId, event.toolName, (i) => ({ ...i, status: 'running', ...(output ? { output } : {}), ...(images.length ? { images } : {}) }), event.parentToolCallId);
      return;
    }
    case 'tool_execution_end':
      f.tool(event.toolCallId, event.toolName, (i) => ({
        ...i,
        status: event.isError ? 'error' : 'done',
        output: resultText(event.result),
        images: resultImages(event.result),
        details: event.result?.details,
        durationMs: event.durationMs ?? (i.startedAt !== null ? now - i.startedAt : null),
      }), event.parentToolCallId);
      return;
    case 'agent_settled': {
      const items = f.items;
      f.cancelTools();
      for (let at = 0; at < items.length; at++) {
        const i = items[at]!;
        let next: Item = i;
        if (i.kind === 'text' && i.streaming) next = { ...i, streaming: false };
        else if (i.kind === 'thinking' && i.live) next = { ...i, live: false };
        if (next !== i) {
          items[at] = next;
          f.changed = true;
        }
      }
      f.set('streaming', false);
      f.set('blocks', null);
      f.set('argStreams', null);
      f.set('messageTs', null);
      const last = items[items.length - 1];
      if (event.aborted && !(last?.kind === 'notice' && last.code === 'aborted')) f.add((id) => ({ kind: 'notice', id, code: 'aborted', tone: 'info', data: {} }));
      return;
    }
    case 'compaction_end': {
      const result = event.result as { summary?: string; tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
      if (result) {
        const after = typeof result.estimatedTokensAfter === 'number' ? result.estimatedTokensAfter : null;
        f.set('request', null);
        f.set('ctx', after);
        if (after !== null) f.set('compactedTo', { ...f.t.compactedTo, [result.summary ?? '']: after });
        f.add((id) => ({ kind: 'compaction', id, reason: event.reason, tokensBefore: result.tokensBefore ?? null, tokensAfter: after, summary: result.summary ?? '' }));
        return;
      }
      if (event.aborted && !event.errorMessage) return;
      f.add((id) => ({ kind: 'notice', id, code: 'compaction-failed', tone: 'warning', data: { message: event.errorMessage ?? null } }));
      return;
    }
    case 'auto_retry_start':
      // The live line tells of the retry; what the failed try left is written again by the next one.
      f.cut(f.t.replyAt);
      return;
    case 'extension_error':
      f.add((id) => ({ kind: 'notice', id, code: 'ext-error', tone: 'error', data: { message: event.error, extension: event.extensionPath } }));
      return;
    case 'extension_ui_request': {
      const req = event;
      if (req.method === 'notify') {
        const tone = req.notifyType === 'error' ? 'error' : req.notifyType === 'warning' ? 'warning' : 'info';
        // Every pi that starts reports them again: the last word counts.
        if (failedMcpServers(req.message ?? '').length > 0) f.dropMcpNotice();
        f.add((id) => ({ kind: 'notice', id, code: 'ext-notify', tone, data: { message: req.message ?? '' } }));
      } else if (req.method === 'select' || req.method === 'confirm' || req.method === 'input' || req.method === 'editor') {
        f.add((id) => ({ kind: 'ext-ui', id, request: req, answer: null }));
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Events come with their receive times in ms (thinking and tool durations). Returns the same
 * object when the events change nothing.
 */
export function applyEvents(t: Transcript, events: ReadonlyArray<readonly [PiEvent, number]>): Transcript {
  const f = new Fold(t);
  for (const [event, now] of events) fold(f, event, now);
  f.showStreamedArgs();
  return f.changed ? f.t : t;
}

export function applyEvent(t: Transcript, event: PiEvent, now: number): Transcript {
  return applyEvents(t, [[event, now]]);
}

/** Appends a local item (an error or notice that is not in the session log). */
export function addLocal(t: Transcript, make: (id: string) => Item): Transcript {
  const f = new Fold(t);
  f.add(make);
  return f.t;
}

export function answerUi(t: Transcript, requestId: string, answer: NonNullable<ExtUiItem['answer']>): Transcript {
  const item = t.items.find((i): i is ExtUiItem => i.kind === 'ext-ui' && i.request.id === requestId);
  if (!item) return t;
  const f = new Fold(t);
  f.update<ExtUiItem>(item.id, (i) => ({ ...i, answer }));
  return f.t;
}
