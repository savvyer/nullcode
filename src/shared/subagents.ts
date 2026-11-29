/**
 * Protocol between the subagents pi extension (pi-extensions/subagents.ts) and the main process.
 *
 * - A subagent is a pi `AgentSession` created inside the pi process of the session that started
 *   it, with a fresh context. Its session file lives under
 *   `<agent dir>/subagents/<top session id>/`, outside `sessions/`, so the session list never shows it.
 * - The extension reports every subagent's state as a `SubagentSnapshot` in a notify line
 *   `nc-ev:subagent:<json>`; the pi host turns it into a `subagent` event and never shows the notify.
 * - The main process calls the extension's commands through src/shared/extension-rpc.ts:
 *   `/nc-subagents <nonce>` lists, `/nc-subagent-stop <nonce> <id>` stops,
 *   `/nc-subagent-send <nonce> <base64url JSON SendRequest>` writes to a subagent from its card.
 */
import type { ThinkingLevel } from './pi-types.ts';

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
/** Notify prefix of snapshots. */
export const EVENT_PREFIX = 'nc-ev:subagent:';
export const LIST_COMMAND = 'nc-subagents';
export const STOP_COMMAND = 'nc-subagent-stop';
export const SEND_COMMAND = 'nc-subagent-send';

/** A subagent id: `sa-` and a short random part. */
export const SUBAGENT_ID = /^sa-[a-z0-9]{1,32}$/;

/**
 * `running`: working; `idle`: finished its run and can be continued; `error`: its run failed;
 * `stopped`: stopped by the user or the parent, never continues.
 */
export type SubagentStatus = 'running' | 'idle' | 'error' | 'stopped';

/** State of one subagent, as the extension reports it. */
export interface SubagentSnapshot {
  v: 1;
  id: string;
  /** The subagent that started this one, or null when the session itself did. */
  parentId: string | null;
  /** Session id of the session that owns the pi process. */
  rootSessionId: string;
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
  code: 'not-found' | 'stopped' | 'invalid-argument' | 'limit';
  message: string;
}

/**
 * Builds the notify text of a snapshot.
 * @param snapshot The state.
 * @returns `nc-ev:subagent:<json>`.
 */
export function eventMessage(snapshot: SubagentSnapshot): string {
  return `${EVENT_PREFIX}${JSON.stringify(snapshot)}`;
}

/**
 * Recognizes a snapshot notify. The JSON comes from our extension in the pi process, but the
 * fields are checked anyway, since the renderer shows them.
 * @param message Notify text.
 * @returns null for another notify; `invalid` for a malformed snapshot; otherwise the snapshot.
 */
export function parseEvent(message: string): SubagentSnapshot | 'invalid' | null {
  if (!message.startsWith(EVENT_PREFIX)) return null;
  try {
    const value = JSON.parse(message.slice(EVENT_PREFIX.length)) as SubagentSnapshot;
    return isSnapshot(value) ? value : 'invalid';
  } catch {
    return 'invalid';
  }
}

const STATUSES: readonly string[] = ['running', 'idle', 'error', 'stopped'];
const nullableString = (v: unknown): boolean => v === null || typeof v === 'string';
const count = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/**
 * Checks the shape of a snapshot.
 * @param v Parsed JSON.
 */
export function isSnapshot(v: unknown): v is SubagentSnapshot {
  if (typeof v !== 'object' || v === null) return false;
  const s = v as Record<string, unknown>;
  const usage = s['usage'] as Record<string, unknown> | null;
  return s['v'] === 1 && typeof s['id'] === 'string' && SUBAGENT_ID.test(s['id'])
    && (s['parentId'] === null || (typeof s['parentId'] === 'string' && SUBAGENT_ID.test(s['parentId'])))
    && typeof s['rootSessionId'] === 'string' && typeof s['toolCallId'] === 'string' && count(s['depth'])
    && typeof s['description'] === 'string' && typeof s['background'] === 'boolean' && STATUSES.includes(s['status'] as string)
    && typeof s['partial'] === 'boolean' && nullableString(s['file']) && nullableString(s['model']) && nullableString(s['thinking'])
    && count(s['turns']) && typeof usage === 'object' && usage !== null
    && ['input', 'output', 'cacheRead', 'cacheWrite', 'cost'].every((k) => count(usage[k]))
    && nullableString(s['activity']) && count(s['startedAt']) && (s['endedAt'] === null || count(s['endedAt'])) && nullableString(s['error']);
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
