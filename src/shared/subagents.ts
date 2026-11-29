/**
 * Protocol between the subagents pi extension (pi-extensions/subagents.ts) and the main process.
 *
 * - A subagent is a pi `AgentSession` created inside the pi process of the session that started
 *   it, with a fresh context; between runs only its session file is kept. The file lives in the
 *   top-level session's data folder (`subagentsDir`, src/shared/session-data.ts), not next to the
 *   transcripts, so the session list never shows it.
 * - The extension reports every subagent's state as a `SubagentSnapshot` on the `subagent` event
 *   channel of src/shared/extension-rpc.ts; the pi host turns it into a `subagent` event.
 * - The main process calls the extension's commands through src/shared/extension-rpc.ts:
 *   `/nc-subagents <nonce>` lists, `/nc-subagent-stop <nonce> <id>` stops,
 *   `/nc-subagent-send <nonce> <base64url JSON SendRequest>` writes to a subagent from its card.
 */
import { isRecord } from './guards.ts';
import { isThinkingLevel, type ThinkingLevel } from './pi-types.ts';

/** Environment variable with the maximum nesting depth (Settings → Agent); 0 turns subagents off. */
export const SUBAGENT_DEPTH_ENV = 'NULLCODE_SUBAGENT_DEPTH';
/** Settings range of the depth: 0 = off, 1 = subagents that cannot start their own. */
export const MAX_SUBAGENT_DEPTH = 5;
/** Default depth: subagents without nesting. */
export const DEFAULT_SUBAGENT_DEPTH = 1;
/** Subagents running at once in one pi process (all depths together). */
export const MAX_RUNNING_SUBAGENTS = 10;
/** Longest final reply handed to the parent; the full reply stays in the subagent's session file. */
export const MAX_RESULT_CHARS = 50_000;

/** Tool names the extension registers; a subagent never gets them unless it may nest. */
export const SUBAGENT_TOOL = 'subagent';
export const SUBAGENT_SEND_TOOL = 'subagent_send';
export const SUBAGENT_STOP_TOOL = 'subagent_stop';
export const SUBAGENT_TOOLS: readonly string[] = [SUBAGENT_TOOL, SUBAGENT_SEND_TOOL, SUBAGENT_STOP_TOOL];

/** Custom message type of a background subagent's result, sent to the parent. */
export const RESULT_MESSAGE = 'nc-subagent-result';
/** Event channel of snapshots (src/shared/extension-rpc.ts). */
export const SUBAGENT_CHANNEL = 'subagent';
export const LIST_COMMAND = 'nc-subagents';
export const STOP_COMMAND = 'nc-subagent-stop';
export const SEND_COMMAND = 'nc-subagent-send';

/** A subagent id: `sa-` and a short random part. */
export const SUBAGENT_ID = /^sa-[a-z0-9]{1,32}$/;

/**
 * `running`: working; `idle`: its run finished; `error`: its run failed; `stopped`: its run was
 * stopped. Any of the last three can be continued with a new message.
 */
export type SubagentStatus = 'running' | 'idle' | 'error' | 'stopped';

/** State of one subagent, as the extension reports it. */
export interface SubagentSnapshot {
  id: string;
  /** The subagent that started this one, or null when the session itself did. */
  parentId: string | null;
  /** Tool call (in the parent's session) that started it. */
  toolCallId: string;
  /** 1 for a subagent the session started, 2 for one a subagent started, ... */
  depth: number;
  description: string;
  background: boolean;
  status: SubagentStatus;
  /** The last run hit `maxTurns` and was stopped early. */
  partial: boolean;
  /** Absolute path of its session file, once pi created it. */
  file: string | null;
  /** `provider/id`. */
  model: string | null;
  thinking: ThinkingLevel | null;
  /** Assistant turns over all runs. */
  turns: number;
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
  /** What it is doing now: the running tool's name, or null. */
  activity: string | null;
  /** Start of the first run and end of the last one (ms since epoch). */
  startedAt: number;
  endedAt: number | null;
  /** Error message of a failed run. */
  error: string | null;
}

/** Argument of the send command. */
export interface SendRequest {
  id: string;
  message: string;
}

/** Reply of the list command. */
export type ListReply = { ok: true; subagents: SubagentSnapshot[] } | SubagentErrorReply;
/** Reply of the stop and send commands. */
export type ActionReply = { ok: true; snapshot: SubagentSnapshot } | SubagentErrorReply;
/** Failure reply. */
export interface SubagentErrorReply {
  ok: false;
  /** `failed`: the subagent could not be opened or written to. */
  code: 'not-found' | 'failed' | 'invalid-argument' | 'limit';
  message: string;
}

const STATUSES: readonly string[] = ['running', 'idle', 'error', 'stopped'];
const nullableString = (v: unknown): boolean => v === null || typeof v === 'string';
const count = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Checks a snapshot from an event. It comes from our extension in the pi process, but the
 * renderer shows its fields, so the shape is checked anyway.
 * @param v Parsed event payload.
 */
export function isSnapshot(v: unknown): v is SubagentSnapshot {
  if (!isRecord(v) || !isRecord(v['usage'])) return false;
  const usage = v['usage'];
  return typeof v['id'] === 'string' && SUBAGENT_ID.test(v['id'])
    && (v['parentId'] === null || (typeof v['parentId'] === 'string' && SUBAGENT_ID.test(v['parentId'])))
    && typeof v['toolCallId'] === 'string' && count(v['depth'])
    && typeof v['description'] === 'string' && typeof v['background'] === 'boolean' && STATUSES.includes(v['status'] as string)
    && typeof v['partial'] === 'boolean' && nullableString(v['file']) && nullableString(v['model']) && (v['thinking'] === null || isThinkingLevel(v['thinking']))
    && count(v['turns']) && ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'].every((k) => count(usage[k]))
    && nullableString(v['activity']) && count(v['startedAt']) && (v['endedAt'] === null || count(v['endedAt'])) && nullableString(v['error']);
}

/**
 * Reads the depth setting from the environment.
 * @param value `process.env[SUBAGENT_DEPTH_ENV]`.
 * @returns 0..MAX_SUBAGENT_DEPTH; the default when unset or malformed.
 */
export function depthFromEnv(value: string | undefined): number {
  if (value === undefined || !/^\d+$/.test(value)) return DEFAULT_SUBAGENT_DEPTH;
  return Math.min(Number(value), MAX_SUBAGENT_DEPTH);
}
