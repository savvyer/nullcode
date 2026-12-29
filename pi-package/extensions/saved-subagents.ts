/**
 * What session files tell of subagents whose pi process is gone (subagents.ts): how the last run of
 * each ended, and whether its caller was told.
 */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isRecord } from '../../src/shared/guards.ts';
import { messageText } from '../../src/shared/pi-types.ts';
import { RESULT_MESSAGE, SUBAGENT_TOOL } from '../../src/shared/subagents.ts';
import { backgroundRecord } from './background.ts';
import { SCRIPT_ABORTED } from './user-stop.ts';

type Entries = ReturnType<ExtensionContext['sessionManager']['getEntries']>;

const timeOf = (entry: { timestamp: string }): number => Date.parse(entry.timestamp);

/** Custom entry in a subagent's file: a run began, ended by itself, or was stopped. One that ended with its pi has only the first. */
export const RUN_ENTRY = 'nc-subagent-run';

export type RunRecord = { status: 'running' } | { status: 'stopped'; stoppedBy: 'user' | 'agent' } | { status: 'idle' | 'error'; partial: boolean; error: string | null };

export interface SavedRun {
  status: 'idle' | 'error' | 'stopped';
  partial: boolean;
  error: string | null;
  /** Null also for a run that ended with its pi. */
  stoppedBy: 'user' | 'agent' | null;
  /** ms since epoch: the last message to it, and the last message of all. */
  askedAt: number;
  lastAt: number;
}

/** How a subagent's last run ended, from the entries of its file. */
export function savedRun(entries: Entries): SavedRun {
  const asked = entries.findLast((e) => e.type === 'message' && e.message.role === 'user');
  const last = entries.findLast((e) => (e.type === 'message' && e.message.role !== 'system') || (e.type === 'custom_message' && e.display));
  const run: SavedRun = { status: 'stopped', partial: false, error: null, stoppedBy: null, askedAt: asked ? timeOf(asked) : 0, lastAt: last ? timeOf(last) : 0 };
  const record = entries.findLast((e) => e.type === 'custom' && e.customType === RUN_ENTRY);
  if (record?.type === 'custom') {
    const data = record.data as RunRecord;
    return data.status === 'running' ? run : { ...run, ...data };
  }
  // Files of earlier versions have no record: the last reply tells it.
  const reply = last?.type === 'message' && last.message.role === 'assistant' ? last.message : null;
  if (reply?.stopReason === 'error') return { ...run, status: 'error', error: reply.errorMessage ?? 'model error' };
  return reply && reply.stopReason !== 'aborted' && reply.stopReason !== 'toolUse' ? { ...run, status: 'idle' } : run;
}

/** The subagents a transcript started, with their files. */
export function startedSubagents(entries: Entries): Map<string, string | undefined> {
  const started = new Map<string, string | undefined>();
  for (const e of entries) {
    // Sessions of earlier versions have no record: their `subagent` tool results tell the same.
    const details = backgroundRecord(e) ?? (e.type === 'message' && e.message.role === 'toolResult' && e.message.toolName === SUBAGENT_TOOL ? e.message.details : undefined);
    if (isRecord(details) && typeof details['id'] === 'string' && 'file' in details) started.set(details['id'], typeof details['file'] === 'string' ? details['file'] : undefined);
  }
  return started;
}

/** How the text of a subagent's result begins. */
export const resultStart = (id: string): string => `<subagent_result id="${id}"`;

/** When the caller's transcript last got a result of the subagent as a message; 0 for never. */
function resultAt(entries: Entries, id: string): number {
  const entry = entries.findLast((e) => (e.type === 'custom_message' && e.customType === RESULT_MESSAGE && isRecord(e.details) && e.details['id'] === id)
    // A finished subagent continues with the result of its own one as its prompt.
    || (e.type === 'message' && e.message.role === 'user' && messageText(e.message.content).startsWith(resultStart(id))));
  return entry ? timeOf(entry) : 0;
}

/**
 * When the call that started the subagent returned its result (`background: false`); 0 when it did
 * not: the call returned the id only, or was cut off with its pi.
 */
function returnedAt(entries: Entries, id: string, toolCallId: string): number {
  // Some providers use a call id again: the result after the record is the one.
  const from = entries.findIndex((e) => backgroundRecord(e)?.id === id);
  // Records of earlier versions do not say it: those count as told, or every old reply would come again.
  const background = from < 0 ? undefined : backgroundRecord(entries[from]!)!.background;
  if (background) return 0;
  for (const e of entries.slice(from + 1)) {
    if (e.type !== 'message' || e.message.role !== 'toolResult') continue;
    if (e.message.toolCallId !== toolCallId && !toolCallId.startsWith(`${e.message.toolCallId}/`)) continue;
    // The script ended without the result. One that the user stopped says so instead: that is told.
    return background === false && e.message.isError && SCRIPT_ABORTED.test(messageText(e.message.content)) ? 0 : timeOf(e);
  }
  return 0;
}

/**
 * Whether the caller's transcript lacks the end of the subagent's last run.
 * @param own The subagent's file is in the caller's own folder. A branch shares the files of its
 *   origin, where a subagent may go on later: that is not the branch's to hear of.
 */
export function untold(entries: Entries, id: string, toolCallId: string, run: SavedRun, own: boolean): boolean {
  const result = resultAt(entries, id);
  const returned = returnedAt(entries, id, toolCallId);
  if (result === 0 && returned === 0) return true;
  if (!own) return false;
  // A call that the user stopped returns before the subagent wrote its last message.
  return result >= returned ? run.lastAt > result : run.askedAt > returned;
}
