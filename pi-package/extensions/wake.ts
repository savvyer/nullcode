/**
 * Messages to the top-level session from work that ended in the background: results of subagents
 * (subagents.ts) and of processes (processes.ts). One that wakes the session is kept until its
 * model got it, since emptying pi's queue (`clear_queue`, when the main process moves a queued
 * message) drops it without a trace; `/nc-subagent-results` (subagents.ts) holds and resends them.
 *
 * Process-wide on `globalThis`: each extension is bundled with its own copy of this module.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export interface WakeMessage { customType: string; content: string; display: boolean; details: { id: string; [key: string]: unknown } }

interface WakeState {
  /** The top-level session's instance of subagents.ts; null between sessions. */
  pi: ExtensionAPI | null;
  /** Sent with a wake, not yet seen by the model. */
  undelivered: WakeMessage[];
  /** The queue is being emptied: messages wait in `undelivered` only. */
  holding: boolean;
}

const KEY = Symbol.for('nullcode.wake');

export function wakeState(): WakeState {
  const stash = globalThis as { [KEY]?: WakeState };
  return (stash[KEY] ??= { pi: null, undelivered: [], holding: false });
}

/** @param wake Start a turn when the session is idle; without it the message is a note pi writes into the session, past the queue. */
export function tellSession(message: WakeMessage, wake: boolean): void {
  const state = wakeState();
  if (wake) state.undelivered.push(message);
  if (!wake || !state.holding) state.pi?.sendMessage(message, { deliverAs: 'followUp', triggerTurn: wake });
}

/** The model got a message: it no longer needs to be kept. */
export function delivered(customType: string, details: unknown): void {
  const id = (details as { id?: unknown } | undefined)?.id;
  const state = wakeState();
  const at = state.undelivered.findIndex((m) => m.customType === customType && m.details.id === id);
  if (at >= 0) state.undelivered.splice(at, 1);
}
