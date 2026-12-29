/**
 * What session files tell of subagents whose pi process is gone (subagents.ts): how the last run of
 * each ended, and whether its caller was told. Nothing is stored for this: a subagent's own file has
 * its transcript, the caller's has the results that reached it.
 */
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { isRecord } from '../../src/shared/guards.ts';
import { messageText } from '../../src/shared/pi-types.ts';
import { GONE_MESSAGE, MOVED_COMMAND, RESULT_MESSAGE as COMMAND_RESULT } from '../../src/shared/processes.ts';
import { RESULT_MESSAGE, SUBAGENT_TOOL } from '../../src/shared/subagents.ts';
import { backgroundRecord } from './background.ts';
import { SCRIPT_ABORTED } from './user-stop.ts';

type Entries = ReturnType<ExtensionContext['sessionManager']['getEntries']>;

const timeOf = (entry: { timestamp: string }): number => Date.parse(entry.timestamp);

export interface SavedRun {
  status: 'idle' | 'error' | 'stopped';
  partial: boolean;
  error: string | null;
  /** ms since epoch: the last message to it, and the last message of all. */
  askedAt: number;
  lastAt: number;
}

/**
 * How a subagent's last run ended, from the entries of its file. `stopped` also when its last reply
 * only waits for a command that moved to the background: its run goes on until that ends.
 */
export function savedRun(entries: Entries, maxTurns: number | null): SavedRun {
  let last: { stopReason?: string; errorMessage?: string } | null = null;
  let askedAt = 0;
  let lastAt = 0;
  let turns = 0;
  const commands = new Set<string>();
  const waitsFor = new Set<string>();
  for (const entry of entries) {
    if (entry.type === 'custom') {
      const record = backgroundRecord(entry);
      if (record?.stopped) waitsFor.delete(record.id);
      else if (record?.command !== undefined) commands.add(record.id);
    } else if (entry.type === 'custom_message') {
      const details = isRecord(entry.details) ? entry.details : {};
      if (entry.customType === COMMAND_RESULT) waitsFor.delete(String(details['id']));
      if (entry.customType === GONE_MESSAGE && Array.isArray(details['ids'])) for (const id of details['ids']) waitsFor.delete(String(id));
      if (!entry.display) continue;
      last = null;
      lastAt = timeOf(entry);
    } else if (entry.type === 'message') {
      const m = entry.message;
      if (m.role === 'system') continue;
      if (m.role === 'user') {
        // A failed or stopped run waits for nothing any more, nor does one that its turn limit cut off.
        const cutOff = maxTurns !== null && turns >= maxTurns && (last === null || last.stopReason === 'toolUse');
        if (cutOff || last?.stopReason === 'error' || last?.stopReason === 'aborted') waitsFor.clear();
        askedAt = timeOf(entry);
        turns = 0;
      } else if (m.role === 'toolResult') {
        for (const text of [messageText(m.content), ...(m.nestedCalls?.calls ?? []).map((c) => c.error ?? '')]) {
          for (const [, id] of text.matchAll(MOVED_COMMAND)) if (commands.has(id!)) waitsFor.add(id!);
        }
      }
      last = m.role === 'assistant' ? m : null;
      if (last) turns++;
      lastAt = timeOf(entry);
    }
  }
  const run = { partial: false, error: null, askedAt, lastAt };
  if (last?.stopReason === 'error') return { ...run, status: 'error', error: last.errorMessage ?? 'model error' };
  if (last && last.stopReason !== 'aborted' && last.stopReason !== 'toolUse' && waitsFor.size === 0) return { ...run, status: 'idle' };
  return maxTurns !== null && turns >= maxTurns ? { ...run, status: 'idle', partial: true } : { ...run, status: 'stopped' };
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

const NO_BACKGROUND = /background['"]?\s*:\s*false/;

/**
 * When the call that started the subagent returned its result (`background: false`); 0 when it did
 * not: the call returned the id only, or was cut off with its pi.
 */
function returnedAt(entries: Entries, id: string, toolCallId: string, run: SavedRun): number {
  // Some providers use a call id again: the result after the record is the one.
  const from = entries.findIndex((e) => backgroundRecord(e)?.id === id);
  let args: Record<string, unknown> | undefined;
  let code = '';
  for (const [i, e] of entries.entries()) {
    if (e.type !== 'message') continue;
    if (e.message.role === 'assistant') {
      for (const c of e.message.content) {
        if (c.type !== 'toolCall') continue;
        if (c.id === toolCallId) args = c.arguments;
        else if (toolCallId.startsWith(`${c.id}/`)) code = String(c.arguments['code']);
      }
    } else if (e.message.role === 'toolResult' && i > from && (e.message.toolCallId === toolCallId || toolCallId.startsWith(`${e.message.toolCallId}/`))) {
      const nested = e.message.nestedCalls?.calls.find((c) => c.id === toolCallId);
      // The script ended without the result. One that the user stopped says so instead: that is told.
      if (nested && e.message.isError && SCRIPT_ABORTED.test(messageText(e.message.content))) return 0;
      const given = nested ? nested.arguments : args;
      // pi leaves long arguments out of a script's calls. Then the script tells whether any call waited, and one that did took as long as the run.
      const waited = given ? given['background'] === false : NO_BACKGROUND.test(code) && (nested?.durationMs ?? 0) >= run.lastAt - run.askedAt;
      return waited ? timeOf(e) : 0;
    }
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
  const returned = returnedAt(entries, id, toolCallId, run);
  if (result === 0 && returned === 0) return true;
  if (!own) return false;
  // A call that the user stopped returns before the subagent wrote its last message.
  return result >= returned ? run.lastAt > result : run.askedAt > returned;
}

/** The same of a subagent whose file is gone: only a call that surely waited for it (`background: false`) told its end. */
export function untoldWithoutFile(entries: Entries, id: string): boolean {
  if (resultAt(entries, id) > 0) return false;
  const from = entries.findIndex((e) => backgroundRecord(e)?.id === id);
  const given = new Map<string, Record<string, unknown>>();
  for (const [i, e] of entries.entries()) {
    if (e.type !== 'message') continue;
    if (e.message.role === 'assistant') {
      for (const c of e.message.content) if (c.type === 'toolCall') given.set(c.id, c.arguments);
    } else if (e.message.role === 'toolResult' && i > from) {
      const calls = e.message.toolName === SUBAGENT_TOOL ? [given.get(e.message.toolCallId)] : (e.message.nestedCalls?.calls ?? []).filter((c) => c.name === SUBAGENT_TOOL).map((c) => c.arguments);
      if (calls.length > 0) return calls.some((args) => args?.['background'] !== false);
    }
  }
  return true;
}
