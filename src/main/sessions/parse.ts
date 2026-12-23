/**
 * pi has no RPC command that lists sessions, so this reads the files, mirroring pi's
 * `SessionManager` listing (`buildSessionInfo`). pi only appends to a session file (it rewrites one
 * in place only to migrate its format), so a summary is parsed incrementally: the returned
 * `SessionParseState` remembers where the last complete line ended, and the next parse reads only
 * the bytes after it. Malformed lines are skipped like pi does.
 */
import { createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import { typedText } from '../../shared/attachment-blocks.ts';
import { isThinkingLevel, messageText, type SessionEntry, type ThinkingLevel } from '../../shared/pi-types.ts';

export interface ParsedSession {
  id: string;
  file: string;
  cwd: string;
  /** Absolute path of the parent file (header `parentSession`). */
  parentFile: string | null;
  createdAt: string;
  modifiedAt: string;
  name: string | null;
  firstMessage: string | null;
  messageCount: number;
  model: { provider: string; id: string } | null;
  thinkingLevel: ThinkingLevel | null;
}

/** Parser state of one file after its last complete line. Treat as opaque; pass it back to `parseSessionFile`. */
export interface SessionParseState {
  /** Null until the header line was read. */
  session: ParsedSession | null;
  /** The first line is not a session header. */
  invalid: boolean;
  /** Time of the latest user or assistant message. */
  latestMessage: string | null;
  /** `firstMessage` is a branch's own, not one copied from its parent. */
  own: boolean;
  /** Byte offset after the last complete line. */
  offset: number;
  /** The header line, to detect an in-place rewrite. */
  header: string | null;
}

const TITLE_MAX = 200;
/** Upper bound of one line (pi never writes lines this large). */
const MAX_LINE_BYTES = 256 * 1024 * 1024;

/** One-line title from a user message: inline attachments removed, whitespace collapsed, capped. */
export function titleFromMessage(text: string): string {
  const clean = typedText(text);
  return clean.length > TITLE_MAX ? `${clean.slice(0, TITLE_MAX - 1)}…` : clean;
}

/** Session timestamps are ISO strings; message timestamps are epoch ms. */
function toIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
  if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
  return null;
}

/** Parses one line; null for blank or malformed lines (an interrupted write: pi skips them too). */
export function record(line: string): Record<string, unknown> | null {
  if (line.trim() === '') return null;
  try {
    const value: unknown = JSON.parse(line);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    // Malformed line: skipped.
    return null;
  }
}

function chatMessage(r: Record<string, unknown>): { role: 'user' | 'assistant'; content?: unknown; timestamp?: unknown } | null {
  if (r['type'] !== 'message') return null;
  const message = r['message'] as { role?: unknown } | undefined;
  return message && (message.role === 'user' || message.role === 'assistant') ? (message as { role: 'user' | 'assistant' }) : null;
}

/**
 * Calls `onLine` for each complete line from byte `start`; `onLine` returns false to stop.
 * @returns The offset after the last line handed to `onLine`, and the unterminated rest (when not stopped).
 */
export async function readLines(file: string, start: number, onLine: (line: string) => boolean | void): Promise<{ offset: number; tail: string }> {
  let offset = start;
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  const stream = createReadStream(file, { start });
  for await (const chunk of stream as AsyncIterable<Buffer>) {
    let from = 0;
    for (let lf = chunk.indexOf(0x0a); lf >= 0; lf = chunk.indexOf(0x0a, from)) {
      const piece = chunk.subarray(from, lf);
      const bytes = pendingBytes > 0 ? Buffer.concat([...pending, piece]) : piece;
      pending = [];
      pendingBytes = 0;
      offset += bytes.length + 1;
      from = lf + 1;
      let line = bytes.toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (onLine(line) === false) return { offset, tail: '' };
    }
    if (from < chunk.length) {
      pending.push(chunk.subarray(from));
      pendingBytes += chunk.length - from;
      if (pendingBytes > MAX_LINE_BYTES) throw new Error(`line longer than ${MAX_LINE_BYTES} bytes in ${file}`);
    }
  }
  return { offset, tail: Buffer.concat(pending).toString('utf8') };
}

/** The entries from byte `from` on, in file order; a line pi is still writing is left out. `next` is where to go on. */
export async function readEntries(file: string, from: number): Promise<{ entries: SessionEntry[]; next: number }> {
  const entries: SessionEntry[] = [];
  const { offset: next } = await readLines(file, from, (line) => {
    const r = record(line);
    if (r && typeof r['type'] === 'string' && r['type'] !== 'session' && typeof r['id'] === 'string') entries.push(r as unknown as SessionEntry);
  });
  return { entries, next };
}

/** Applies one line to a parser state; returns false once the file is known not to be a session. */
function applyLine(state: SessionParseState, file: string, line: string, mtime: Date | undefined): boolean {
  const r = record(line);
  if (!r) return !state.invalid;
  if (!state.session) {
    if (r['type'] !== 'session' || typeof r['id'] !== 'string' || typeof r['cwd'] !== 'string') {
      state.invalid = true;
      return false;
    }
    const created = toIso(r['timestamp']) ?? (mtime ?? new Date(0)).toISOString();
    state.header = line;
    state.session = {
      id: r['id'],
      file,
      cwd: r['cwd'],
      parentFile: typeof r['parentSession'] === 'string' ? r['parentSession'] : null,
      createdAt: created,
      modifiedAt: created,
      name: null,
      firstMessage: null,
      messageCount: 0,
      model: null,
      thinkingLevel: null,
    };
    return true;
  }
  const session = state.session;
  switch (r['type']) {
    case 'session_info':
      session.name = typeof r['name'] === 'string' && r['name'].trim() ? r['name'].trim() : null;
      break;
    case 'model_change':
      if (typeof r['provider'] === 'string' && typeof r['modelId'] === 'string') session.model = { provider: r['provider'], id: r['modelId'] };
      break;
    case 'thinking_level_change':
      if (isThinkingLevel(r['thinkingLevel'])) session.thinkingLevel = r['thinkingLevel'];
      break;
    case 'message': {
      const message = chatMessage(r);
      if (!message) break;
      session.messageCount++;
      state.latestMessage = toIso(message.timestamp) ?? toIso(r['timestamp']) ?? state.latestMessage;
      // A branch begins with copies of its parent's messages, and is told from it by the first of its own.
      const own = session.parentFile !== null && (toIso(message.timestamp) ?? '') >= session.createdAt;
      if (message.role === 'user' && (session.firstMessage === null || (own && !state.own))) {
        const title = titleFromMessage(messageText(message.content));
        if (title) {
          session.firstMessage = title;
          state.own = own;
        }
      }
      break;
    }
    default:
      break;
  }
  return true;
}

function copyState(state: SessionParseState): SessionParseState {
  return { ...state, session: state.session ? { ...state.session } : null };
}

/** Whether the file still starts with the header line `state` was parsed from (no in-place rewrite). */
async function sameHeader(file: string, state: SessionParseState): Promise<boolean> {
  if (state.header === null) return false;
  const expected = Buffer.from(`${state.header}\n`);
  const handle = await open(file, 'r');
  try {
    const actual = Buffer.alloc(expected.length);
    const { bytesRead } = await handle.read(actual, 0, expected.length, 0);
    return bytesRead === expected.length && actual.equals(expected);
  } finally {
    await handle.close();
  }
}

/**
 * @param options `mtime`: creation time fallback when the header has none. `from`: the state of an
 *   earlier parse of the same file; only bytes after it are read when the file still starts with
 *   the same header and is not shorter (`size`).
 * @returns The summary and the state for the next parse, or null when the first line is not a session header.
 */
export async function parseSessionFile(file: string, options: { mtime?: Date; from?: SessionParseState; size?: number } = {}): Promise<{ session: ParsedSession; state: SessionParseState } | null> {
  const { from } = options;
  const resume = from && !from.invalid && from.session && (options.size ?? Infinity) >= from.offset && (await sameHeader(file, from));
  const state: SessionParseState = resume ? copyState(from) : { session: null, invalid: false, latestMessage: null, own: false, offset: 0, header: null };
  const { offset, tail } = await readLines(file, state.offset, (line) => applyLine(state, file, line, options.mtime));
  state.offset = offset;
  if (state.invalid) return null;
  // An unterminated last line is a write in progress: it counts now but is read again next time.
  const result = tail ? copyState(state) : state;
  if (tail) applyLine(result, file, tail, options.mtime);
  if (!result.session || result.invalid) return null;
  const session = { ...result.session };
  if (result.latestMessage) session.modifiedAt = result.latestMessage;
  return { session, state };
}

/**
 * User and assistant text of a session file (text blocks only), for search and "@chat".
 * Reading stops once `limit` characters are collected.
 * @returns The text, or null when the first line is not a session header.
 */
export async function readSessionText(file: string, limit: number): Promise<string | null> {
  let text = '';
  let header = false;
  let invalid = false;
  const take = (line: string): boolean => {
    const r = record(line);
    if (!r) return true;
    if (!header) {
      header = r['type'] === 'session';
      invalid = !header;
      return header;
    }
    const message = chatMessage(r);
    const body = message ? messageText(message.content) : '';
    if (body) text += `${body.slice(0, limit - text.length)}\n`;
    return text.length < limit;
  };
  const { tail } = await readLines(file, 0, take);
  if (tail && !invalid) take(tail);
  return header ? text : null;
}
