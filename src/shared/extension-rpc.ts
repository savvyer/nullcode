/**
 * Calls from the main process into nullcode's pi extensions. pi RPC has no command for extension
 * calls, so the main process sends a registered extension command through `prompt`
 * (`/<command> <nonce> <args...>`). pi runs extension commands before answering with
 * `disposition: "handled"`, and the command replies with `ctx.ui.notify(replyMessage(nonce, value))`,
 * which RPC delivers as an `extension_ui_request` notify line before the response line. The pi
 * host intercepts these notifies (`parseReply`) and never forwards them to the UI.
 *
 * Extensions also push events on their own with `ctx.ui.notify(eventMessage(channel, value))`;
 * the host recognizes them with `parseEvent` and never shows them either.
 */
import { AppFailure, type AppErrorCode } from './errors.ts';
import { isRecord } from './guards.ts';

/** Prefix of notify messages that carry a reply. */
export const REPLY_PREFIX = 'nc:';
/** Prefix of notify messages that carry an event: `nc-ev:<channel>:<json>`. */
export const EVENT_PREFIX = 'nc-ev:';
/** An event channel name. */
export const CHANNEL = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * The notify text of an event.
 * @param channel Channel name (`CHANNEL`).
 * @param value JSON-serializable payload.
 * @returns `nc-ev:<channel>:<json>`.
 */
export function eventMessage(channel: string, value: unknown): string {
  return `${EVENT_PREFIX}${channel}:${JSON.stringify(value)}`;
}

/**
 * Recognizes an event notify.
 * @param message Notify text.
 * @returns null for another notify; otherwise the channel and the parsed payload (undefined when malformed).
 */
export function parseEvent(message: string): { channel: string; value: unknown } | null {
  if (!message.startsWith(EVENT_PREFIX)) return null;
  const rest = message.slice(EVENT_PREFIX.length);
  const colon = rest.indexOf(':');
  const channel = colon < 0 ? '' : rest.slice(0, colon);
  if (!CHANNEL.test(channel)) return { channel: '', value: undefined };
  try {
    return { channel, value: JSON.parse(rest.slice(colon + 1)) as unknown };
  } catch {
    return { channel, value: undefined };
  }
}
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

/**
 * Encodes a JSON value as base64url without padding (safe as one command argument).
 * @param value Any JSON-serializable value.
 * @returns The encoded text.
 */
export function encodeArg(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Decodes `encodeArg` output.
 * @param text base64url text.
 * @returns The parsed value; throws on malformed input.
 */
export function decodeArg(text: string): unknown {
  const base64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(base64 + '='.repeat((4 - (base64.length % 4)) % 4));
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * Checks a command's reply: `{ ok: true, ... }`, or `{ ok: false, code, message }` turned into an
 * `AppFailure` with the app error code the command's code maps to.
 * @param text Reply JSON text from `PiProcess.callExtension`.
 * @param codes The command's error codes mapped to app error codes.
 * @param what What the extension is, for messages ("checkpoint", "subagent").
 * @returns The successful reply.
 */
export function parseExtensionReply<T extends { ok: true }, C extends string>(text: string, codes: Record<C, AppErrorCode>, what: string): T {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new AppFailure('pi-error', `malformed ${what} reply`);
  }
  if (!isRecord(value) || typeof value['ok'] !== 'boolean') throw new AppFailure('pi-error', `malformed ${what} reply`);
  if (value['ok']) return value as T;
  const code = value['code'];
  const message = typeof value['message'] === 'string' ? value['message'] : `${what} command failed`;
  throw new AppFailure(codes[code as C] ?? 'pi-error', message, { reason: typeof code === 'string' ? code : null });
}
