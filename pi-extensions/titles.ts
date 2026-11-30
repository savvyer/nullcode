/**
 * nullcode titles: a pi extension that names a session after its first user message, with one short
 * request to the session's own model (prompt and reply cleanup: src/shared/titles.ts).
 *
 * - Runs when a run starts from a user prompt (`before_agent_start`, before pi appends the message)
 *   in a session that has no name and no earlier user message, so a session renamed by the user, a
 *   branch (fork and clone copy the name) and an old session never get a new title.
 * - The request runs beside the turn and does not delay it; it uses the session's model and key
 *   (`ctx.modelRegistry`) without reasoning or prompt caching. A failure leaves the session
 *   unnamed, so the sidebar keeps showing the first message.
 * - The name is set with `pi.setSessionName` (a `session_info` entry and `session_info_changed`,
 *   as the RPC `set_session_name`), unless the user named the session while the request ran.
 *   Replacing or ending the session (`session_shutdown`) cancels the request.
 * - Only the session's own instance: subagents are named by their task.
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { randomUUID } from 'node:crypto';
import { cleanTitle, TITLE_SYSTEM_PROMPT, titleInput } from '../src/shared/titles.ts';

/** Longest wait for the title. */
const TIMEOUT_MS = 60_000;
/** Output budget: enough for a model that reasons although asked not to. */
const MAX_TOKENS = 2048;

/**
 * Asks the session's model for a title.
 * @param ctx Context of the run's handler.
 * @param text The typed text of the first message.
 * @param signal Cancels the request.
 * @returns The title, or null.
 */
async function requestTitle(ctx: ExtensionContext, text: string, signal: AbortSignal): Promise<string | null> {
  const model = ctx.model;
  if (!model) return null;
  const stream = ctx.modelRegistry.streamSimple(
    model,
    { systemPrompt: TITLE_SYSTEM_PROMPT, messages: [{ role: 'user', content: [{ type: 'text', text: `<message>\n${text}\n</message>` }], timestamp: Date.now() }] },
    { maxTokens: MAX_TOKENS, signal, cacheRetention: 'none', sessionId: randomUUID() },
  );
  const reply = await stream.result();
  if (reply.stopReason === 'error' || reply.stopReason === 'aborted') return null;
  return cleanTitle(reply.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('\n'));
}

/** Extension entry point. */
export default function titles(pi: ExtensionAPI): void {
  let pending: AbortController | null = null;
  pi.on('before_agent_start', (event, ctx) => {
    if (event.messageType !== 'user' || pending || pi.getSessionName()) return;
    if (ctx.sessionManager.getEntries().some((e) => e.type === 'message' && e.message.role === 'user')) return;
    const text = titleInput(event.prompt);
    if (!text) return;
    const controller = new AbortController();
    pending = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    requestTitle(ctx, text, signal)
      .then((title) => {
        if (title && !signal.aborted && !pi.getSessionName()) pi.setSessionName(title);
      })
      .catch((error: unknown) => {
        if (!signal.aborted) console.error(`nullcode titles: ${error instanceof Error ? error.message : String(error)}`);
      });
  });
  pi.on('session_shutdown', () => pending?.abort());
}
