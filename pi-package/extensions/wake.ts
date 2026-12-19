/**
 * Messages to the top-level session from work that ended in the background: results of subagents
 * (subagents.ts) and of processes (processes.ts). One that wakes the session is kept until its
 * model got it, and `/nc-wake` holds and resends them around `clear_queue` (src/shared/wake.ts).
 *
 * Process-wide on `globalThis`: each extension is bundled with its own copy of this module. Loaded
 * after the extensions that send, so their notes at `session_shutdown` still go out.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { WAKE_COMMAND, WAKE_MODES } from '../../src/shared/wake.ts';

export interface WakeMessage { customType: string; content: string; display: boolean; details: { id: string; [key: string]: unknown } }

interface WakeState {
  /** The top-level session; null between sessions. */
  pi: ExtensionAPI | null;
  /** Sent with a wake, not yet seen by the model. */
  undelivered: WakeMessage[];
  /** The queue is being emptied: messages wait in `undelivered` only. */
  holding: boolean;
}

const KEY = Symbol.for('nullcode.wake');

function wakeState(): WakeState {
  const stash = globalThis as { [KEY]?: WakeState };
  return (stash[KEY] ??= { pi: null, undelivered: [], holding: false });
}

/** @param wake Start a turn when the session is idle; without it the message is a note pi writes into the session, past the queue. */
export function tellSession(message: WakeMessage, wake: boolean): void {
  const state = wakeState();
  if (wake) state.undelivered.push(message);
  if (!wake || !state.holding) state.pi?.sendMessage(message, { deliverAs: 'followUp', triggerTurn: wake });
}

export default function wake(pi: ExtensionAPI): void {
  wakeState().pi = pi;

  pi.on('session_shutdown', () => {
    Object.assign(wakeState(), { pi: null, undelivered: [], holding: false });
  });

  pi.on('message_start', ({ message }) => {
    if (message.role !== 'custom') return;
    const id = (message.details as { id?: unknown } | undefined)?.id;
    const state = wakeState();
    const at = state.undelivered.findIndex((m) => m.customType === message.customType && m.details.id === id);
    if (at >= 0) state.undelivered.splice(at, 1);
  });

  pi.registerCommand(WAKE_COMMAND, {
    description: 'nullcode: keep background results while the queue is rebuilt',
    handler: async (args, ctx) => {
      const [nonce = '', mode = ''] = args.trim().split(/\s+/);
      if (!NONCE.test(nonce)) return;
      if (!(WAKE_MODES as readonly string[]).includes(mode)) return ctx.ui.notify(replyMessage(nonce, { ok: false, code: 'invalid-argument', message: 'unknown mode' }), 'info');
      const state = wakeState();
      state.holding = mode === 'hold';
      if (!state.holding) {
        const wakes = mode === 'wake';
        const messages = state.undelivered;
        if (!wakes) state.undelivered = [];
        for (const message of [...messages]) pi.sendMessage(message, { deliverAs: 'followUp', triggerTurn: wakes });
      }
      ctx.ui.notify(replyMessage(nonce, { ok: true }), 'info');
    },
  });
}
