/**
 * Snapshots files before the `write` and `edit` tools change them and puts a file back to one of
 * its snapshots on request. Protocol and record fields: src/shared/checkpoints.ts. pi's `write` results
 * carry no diff and no previous content, which is why the old content is recorded here.
 *
 * Not covered: changes made by `bash` (no snapshot), and parallel sibling calls on the same file
 * (each snapshot is taken before either runs, so both record the same old content).
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isBinary, samePath, writeFileAtomic } from '../../src/main/fs-util.ts';
import { blobFile, blobPath, blobsDir } from '../../src/main/session-paths.ts';
import {
  CHECKPOINT_ENTRY,
  LIST_COMMAND,
  MAX_SNAPSHOT_BYTES,
  REVERT_COMMAND,
  REVERT_ENTRY,
  type CheckpointInfo,
  type CheckpointRecord,
  type ErrorReply,
  type ListReply,
  type RevertRecord,
  type RevertReply,
  type RevertRequest,
} from '../../src/shared/checkpoints.ts';
import { diffStats, lineDiff } from '../../src/shared/diff.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { decodeArg, NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { SESSIONS_DIR_ENV } from '../../src/shared/session-data.ts';

/** Snapshot taken in `tool_call`, completed into a record in `tool_result`. */
interface Pending {
  toolCallId: string;
  parentToolCallId?: string;
  tool: 'write' | 'edit';
  path: string;
  existed: boolean;
  before: string | null;
  size: number;
  binary: boolean;
  /** Old content of a text file a `write` replaces. */
  data?: Buffer;
  store: string;
  skipped?: CheckpointRecord['skipped'];
  /** For a skipped one, `stampOf` before the call. */
  stamp?: string | null;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** pi's `normalizeWindowsShellPath` (pi 1.11.0, utils/paths.js, not exported): drive paths of Git Bash, Cygwin and WSL. */
export function windowsShellPath(value: string): string {
  const match = value.includes('\\') ? null : /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
  return match ? `${match[1]!.toUpperCase()}:\\${(match[2] ?? '').replaceAll('/', '\\')}` : value;
}

/** pi's `resolveToCwd` (pi 1.11.0, core/tools/path-utils.js, not exported). */
function resolveToolPath(input: string, cwd: string): string {
  let value = process.platform === 'win32' ? windowsShellPath(input) : input;
  if (value === '~') value = os.homedir();
  else if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) value = path.join(os.homedir(), value.slice(2));
  else if (/^file:\/\//.test(value)) value = fileURLToPath(value);
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(cwd, value);
}

/** The spellings pi's `edit` looks a file up by, in its order (pi 1.11.0 `readCandidates`, core/tools/path-utils.js, not exported). */
function spellings(input: string): string[] {
  const written = input.startsWith('file://') ? fileURLToPath(input) : input;
  return [written, written.replace(UNICODE_SPACES, ' ')].flatMap((value) => {
    const decomposed = value.normalize('NFD');
    return [value, value.replace(/ (AM|PM)\./gi, '\u202F$1.'), decomposed, value.replace(/'/g, '\u2019'), decomposed.replace(/'/g, '\u2019')];
  });
}

/** The file a call changes: `write` takes the path as written, `edit` the first spelling that names an entry. */
export async function toolFile(tool: 'write' | 'edit', input: string, cwd: string): Promise<string> {
  const written = resolveToolPath(input, cwd);
  if (tool === 'write') return written;
  for (const file of new Set(spellings(input).map((spelling) => resolveToolPath(spelling, cwd)))) {
    try {
      await lstat(file);
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return file;
    }
  }
  return written;
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

type FileState = { kind: 'missing' } | { kind: 'file'; data: Buffer } | { kind: 'skipped'; reason: NonNullable<CheckpointRecord['skipped']>; size: number };

async function readState(file: string): Promise<FileState> {
  let info;
  try {
    info = await stat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'skipped', reason: 'unreadable', size: 0 };
  }
  if (!info.isFile()) return { kind: 'skipped', reason: 'not-a-file', size: info.size };
  if (info.size > MAX_SNAPSHOT_BYTES) return { kind: 'skipped', reason: 'too-large', size: info.size };
  try {
    return { kind: 'file', data: await readFile(file) };
  } catch {
    // Permission or race with deletion: record the change without content.
    return { kind: 'skipped', reason: 'unreadable', size: info.size };
  }
}

/** Tells whether a file whose content was not read has changed; null when there is none to look at. */
async function stampOf(file: string): Promise<string | null> {
  try {
    const info = await stat(file, { bigint: true });
    return `${info.size}:${info.mtimeNs}`;
  } catch {
    return null;
  }
}

/** Hash of the content, null when the file is missing, undefined when it cannot be read. */
function hashOf(state: FileState): string | null | undefined {
  if (state.kind === 'missing') return null;
  if (state.kind === 'file') return sha256(state.data);
  return undefined;
}

async function storeBlob(root: string, store: string, data: Buffer): Promise<string> {
  const hash = sha256(data);
  const target = blobFile(root, store, hash);
  try {
    await stat(target);
    return hash;
  } catch {
    // Not stored yet.
  }
  await writeFileAtomic(target, data);
  return hash;
}

/**
 * A branch starts with the records of the session it was made from. Their old content gets a place
 * in the branch's own folder too, so that a revert there does not depend on that session, which may be deleted.
 * @param parentFile The session file of that session. One that made a change itself may be further up and gone.
 */
async function adoptBlobs(root: string, own: string, parentFile: string | undefined, records: readonly CheckpointRecord[]): Promise<void> {
  // Several sessions may have stored the same content, and any of them may be gone.
  const foreign = new Map<string, Set<string>>();
  for (const { store, before } of records) if (store !== own && before) foreign.set(before, (foreign.get(before) ?? new Set()).add(store));
  if (foreign.size === 0) return;
  // `<timestamp>_<id>.jsonl`.
  const parent = parentFile && path.basename(parentFile, '.jsonl').replace(/^[^_]*_/, '');
  await mkdir(blobsDir(root, own), { recursive: true });
  for (const [hash, stores] of foreign) {
    const to = blobPath(root, own, hash);
    for (const from of [parent, ...stores].map((id) => id && blobPath(root, id, hash))) {
      if (!from || !to) continue;
      try {
        await link(from, to).catch(async (error: NodeJS.ErrnoException) => {
          // Not every file system has hard links.
          if (error.code !== 'EEXIST') await storeBlob(root, own, await readFile(from));
        });
        break;
      } catch {
        // Gone with its session.
      }
    }
  }
}

function relPath(file: string, cwd: string): string {
  const rel = path.relative(cwd, file);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return file;
  return rel.split(path.sep).join('/');
}

/** Oldest first. */
export function listCheckpoints(entries: ReadonlyArray<{ type: string; customType?: string; data?: unknown }>, cwd: string): CheckpointInfo[] {
  const records: CheckpointRecord[] = [];
  const reverted = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== 'custom') continue;
    if (entry.customType === CHECKPOINT_ENTRY) records.push(entry.data as CheckpointRecord);
    else if (entry.customType === REVERT_ENTRY) reverted.add((entry.data as RevertRecord).checkpointId);
  }
  return records.map((record) => ({
    ...record,
    relPath: relPath(record.path, cwd),
    reverted: reverted.has(record.id),
  }));
}

function reply(ctx: ExtensionContext, nonce: string, value: ListReply | RevertReply): void {
  ctx.ui.notify(replyMessage(nonce, value), 'info');
}

function failure(code: ErrorReply['code'], message: string): ErrorReply {
  return { ok: false, code, message };
}

/**
 * Whether undoing these changes of one file, oldest first, also undoes someone else's: made between
 * two of them or after the last. Calls that ran in parallel all start from the same old content, so
 * a change may start from any content known so far, not only from what the one before it left.
 */
function changedByOthers(undone: readonly CheckpointRecord[], current: string | null): boolean {
  const known = new Set([undone[0]!.before]);
  for (const cp of undone) {
    if (cp.skipped || !known.has(cp.before)) return true;
    known.add(cp.after);
  }
  return current !== undone.at(-1)!.after;
}

async function revert(root: string, ctx: ExtensionContext, request: RevertRequest, append: (data: RevertRecord) => void): Promise<RevertReply> {
  const list = listCheckpoints(ctx.sessionManager.getBranch(), ctx.cwd);
  const at = list.findIndex((cp) => cp.id === request.checkpointId && !cp.reverted);
  const target = list[at];
  if (!target) return failure('not-found', `no revertible checkpoint ${request.checkpointId}`);
  const undone = list.slice(at).filter((cp) => !cp.reverted && samePath(cp.path, target.path));
  if (target.skipped || (target.existed && !target.before)) return failure('not-revertible', `no snapshot was stored for ${target.relPath} (${target.skipped ?? 'missing'})`);
  const current = hashOf(await readState(target.path));
  if (current === undefined) return failure('io', `cannot read ${target.relPath}`);
  if (!request.force && changedByOthers(undone, current)) return failure('conflict', `${target.relPath} was also changed by others since the checkpoint`);
  try {
    if (target.existed && target.before) {
      const blob = blobPath(root, ctx.sessionManager.getSessionId(), target.before);
      if (!blob) return failure('io', 'malformed checkpoint record');
      const data = await readFile(blob).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        throw new Error(target.store === ctx.sessionManager.getSessionId() ? 'the old content is missing' : 'the old content was deleted with the session it was branched from');
      });
      if (sha256(data) !== target.before) return failure('io', `snapshot of ${target.relPath} is corrupted`);
      await mkdir(path.dirname(target.path), { recursive: true });
      await writeFile(target.path, data);
    } else {
      await rm(target.path, { force: true });
    }
  } catch (error) {
    return failure('io', `revert of ${target.relPath} failed: ${errorMessage(error)}`);
  }
  for (const cp of undone) append({ v: 1, checkpointId: cp.id, path: cp.path, timestamp: new Date().toISOString() });
  return { ok: true };
}

/**
 * @param storeOf The session whose data folder keeps the blobs: its own, or for a subagent the
 *   top-level session's, so deleting that session removes them.
 */
export function createCheckpoints(storeOf: (ctx: ExtensionContext) => string): (pi: ExtensionAPI) => void {
  return (pi) => checkpoints(pi, storeOf);
}

function checkpoints(pi: ExtensionAPI, storeOf: (ctx: ExtensionContext) => string): void {
  const root = process.env[SESSIONS_DIR_ENV];
  const pending = new Map<string, Pending[]>();

  pi.on('session_start', async (_event, ctx) => {
    if (root) await adoptBlobs(root, storeOf(ctx), ctx.sessionManager.getHeader()?.parentSession, listCheckpoints(ctx.sessionManager.getBranch(), ctx.cwd));
  });

  pi.on('tool_call', async (event, ctx) => {
    if (!root || (event.toolName !== 'write' && event.toolName !== 'edit')) return;
    const input = event.input as { path?: unknown };
    if (typeof input.path !== 'string' || input.path === '') return;
    const file = await toolFile(event.toolName, input.path, ctx.cwd);
    const store = storeOf(ctx);
    const state = await readState(file);
    const snapshot: Pending = { toolCallId: event.toolCallId, tool: event.toolName, path: file, existed: state.kind !== 'missing', before: null, size: 0, binary: false, store };
    if (event.parentToolCallId) snapshot.parentToolCallId = event.parentToolCallId;
    if (state.kind === 'file') {
      snapshot.size = state.data.length;
      snapshot.binary = isBinary(state.data);
      if (snapshot.tool === 'write' && !snapshot.binary) snapshot.data = state.data;
      try {
        snapshot.before = await storeBlob(root, store, state.data);
      } catch {
        // Store not writable: keep going without a snapshot rather than blocking the tool.
        snapshot.skipped = 'unreadable';
      }
    } else if (state.kind === 'skipped') {
      snapshot.size = state.size;
      snapshot.skipped = state.reason;
    }
    if (snapshot.skipped) snapshot.stamp = await stampOf(file);
    const list = pending.get(event.toolCallId) ?? [];
    list.push(snapshot);
    pending.set(event.toolCallId, list);
  });

  pi.on('tool_result', async (event) => {
    const list = pending.get(event.toolCallId);
    if (!list) return;
    pending.delete(event.toolCallId);
    const created: Array<Pick<CheckpointRecord, 'id' | 'path' | 'existed' | 'size' | 'binary' | 'lines' | 'skipped'>> = [];
    for (const snap of list) {
      const now = await readState(snap.path);
      const after = hashOf(now);
      const unchanged = snap.skipped ? await stampOf(snap.path) === snap.stamp : after === snap.before;
      if (unchanged) continue;
      const record: CheckpointRecord = {
        v: 1,
        id: randomUUID(),
        toolCallId: snap.toolCallId,
        tool: snap.tool,
        path: snap.path,
        existed: snap.existed,
        before: snap.before,
        after: after ?? null,
        size: snap.size,
        binary: snap.binary,
        store: snap.store,
        timestamp: new Date().toISOString(),
      };
      if (snap.parentToolCallId) record.parentToolCallId = snap.parentToolCallId;
      if (snap.skipped) record.skipped = snap.skipped;
      if (snap.tool === 'write' && !snap.skipped && !snap.binary && now.kind === 'file' && !isBinary(now.data)) {
        const { add, del } = diffStats(lineDiff(snap.data?.toString('utf8') ?? null, now.data.toString('utf8'), true));
        record.lines = { added: add, removed: del };
      }
      pi.appendEntry(CHECKPOINT_ENTRY, record);
      created.push({ id: record.id, path: record.path, existed: record.existed, size: record.size, binary: record.binary, ...(record.lines ? { lines: record.lines } : {}), ...(record.skipped ? { skipped: record.skipped } : {}) });
    }
    if (created.length === 0) return;
    const details = event.details && typeof event.details === 'object' ? (event.details as Record<string, unknown>) : {};
    return { details: { ...details, checkpoint: created[0], ...(created.length > 1 ? { checkpoints: created } : {}) } };
  });

  // A call that was aborted or blocked before running never gets a tool_result.
  pi.on('agent_end', () => {
    pending.clear();
  });

  pi.registerCommand(LIST_COMMAND, {
    description: 'nullcode internal: list file checkpoints',
    handler: async (args, ctx) => {
      const nonce = args.trim();
      if (!NONCE.test(nonce)) return;
      reply(ctx, nonce, { ok: true, checkpoints: listCheckpoints(ctx.sessionManager.getBranch(), ctx.cwd) });
    },
  });

  pi.registerCommand(REVERT_COMMAND, {
    description: 'nullcode internal: revert a file to a checkpoint',
    handler: async (args, ctx) => {
      const [nonce = '', encoded = ''] = args.trim().split(/\s+/);
      if (!NONCE.test(nonce)) return;
      if (!root) return reply(ctx, nonce, failure('io', `${SESSIONS_DIR_ENV} is not set`));
      if (!ctx.isIdle()) return reply(ctx, nonce, failure('busy', 'stop the agent before reverting'));
      let request: RevertRequest;
      try {
        const value = decodeArg(encoded) as { checkpointId?: unknown; force?: unknown };
        if (typeof value.checkpointId !== 'string') throw new Error('checkpointId must be a string');
        request = { checkpointId: value.checkpointId, force: value.force === true };
      } catch (error) {
        return reply(ctx, nonce, failure('invalid-argument', errorMessage(error)));
      }
      reply(ctx, nonce, await revert(root, ctx, request, (data) => pi.appendEntry(REVERT_ENTRY, data)));
    },
  });
}

/** The session's own instance keeps the blobs in its own data folder. */
export default createCheckpoints((ctx) => ctx.sessionManager.getSessionId());
