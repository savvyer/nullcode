/**
 * Tells the model that it was the user who stopped a command or a script: pi says only that it was
 * aborted, and the model takes that for a failure and tries again.
 */
import type { ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { CODEMODE_TOOL } from '../../src/shared/tool-namespaces.ts';

/** pi aborts a running turn also when its input ended: the app closed. */
export const appClosed = (): boolean => process.stdin.readableEnded;

export const SCRIPT_ABORTED = /Script aborted: .*/;

/** pi's words (1.11.0), by tool. */
const ABORTED: Record<string, { said: RegExp; by: string }> = {
  bash: { said: /Command aborted$/, by: 'The user stopped this command.' },
  [CODEMODE_TOOL]: { said: SCRIPT_ABORTED, by: 'The user stopped this script.' },
};

/** @param byUser Whether an abort of this session's turn is the user's. */
export function createUserStop(byUser: () => boolean): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    pi.on('tool_result', (event, ctx) => {
      const aborted = ABORTED[event.toolName];
      if (!aborted || !event.isError || !ctx.signal?.aborted || !byUser()) return undefined;
      return { content: event.content.map((c) => (c.type === 'text' ? { ...c, text: c.text.replace(aborted.said, aborted.by) } : c)) };
    });
  };
}

/** The session's own instance. */
export default createUserStop(() => !appClosed());
