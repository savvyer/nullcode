/**
 * Calls from the main process into nullcode's pi extensions. pi RPC has no command for extension
 * calls, so the main process sends a registered extension command through `prompt`
 * (`/<command> <nonce> <args...>`). pi runs extension commands before answering with
 * `disposition: "handled"`, and the command replies with `ctx.ui.notify(replyMessage(nonce, value))`,
 * which RPC delivers as an `extension_ui_request` notify line before the response line. The pi
 * host intercepts these notifies (`parseReply`) and never forwards them to the UI.
 */

/** Prefix of notify messages that carry a reply. */
export const REPLY_PREFIX = 'nc:';
/** A call nonce: one command argument without spaces. */
export const NONCE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The notify text of a reply.
 * @param nonce The call's nonce.
 * @param value JSON-serializable reply.
 * @returns `nc:<nonce>:<json>`.
 */
export function replyMessage(nonce: string, value: unknown): string {
  return `${REPLY_PREFIX}${nonce}:${JSON.stringify(value)}`;
}

/**
 * Recognizes a reply notify.
 * @param message Notify text.
 * @returns null for an ordinary notify; otherwise the nonce and the reply JSON text (nonce null when malformed).
 */
export function parseReply(message: string): { nonce: string | null; text: string } | null {
  if (!message.startsWith(REPLY_PREFIX)) return null;
  const rest = message.slice(REPLY_PREFIX.length);
  const colon = rest.indexOf(':');
  return colon < 0 ? { nonce: null, text: '' } : { nonce: rest.slice(0, colon), text: rest.slice(colon + 1) };
}
