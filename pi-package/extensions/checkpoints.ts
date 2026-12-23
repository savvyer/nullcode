/**
 * Snapshots files before the `write` and `edit` tools change them and reverts the last change of a
 * file on request. Protocol and record fields: src/shared/checkpoints.ts. pi's `write` results
 * carry no diff and no previous content, which is why the old content is recorded here.
 *
 * Not covered: changes made by `bash` (no snapshot), and parallel sibling calls on the same file
 * (each snapshot is taken before either runs, so both record the same old content).
 */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathKey, writeFileAtomic } from '../../src/main/fs-util.ts';
import { blobFile, blobPath } from '../../src/main/session-paths.ts';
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
} from '../../src/shared/checkpoints.ts';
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
  store: string;
  skipped?: CheckpointRecord['skipped'];
  /** For a skipped one, `stampOf` before the call. */
  stamp?: string | null;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** pi's `normalizeWindowsShellPath` (pi 1.10.0, utils/paths.js, not exported): drive paths of Git Bash, Cygwin and WSL. */
export function windowsShellPath(value: string): string {
  const match = value.includes('\\') ? null : /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
  return match ? `${match[1]!.toUpperCase()}:\\${(match[2] ?? '').replaceAll('/', '\\')}` : value;
}

/**
 * Resolves a tool path argument the way pi's tools do (`resolveToCwd` in pi 1.10.0
 * core/tools/path-utils.js): Unicode spaces become spaces, a leading `@` is dropped, `~` expands,
 * `file://` URLs convert, and on Windows shell paths become drive paths.
 */
export function resolveToolPath(input: string, cwd: string): string {
  let value = input.replace(UNICODE_SPACES, ' ');
  if (value.startsWith('@')) value = value.slice(1);
  if (process.platform === 'win32') value = windowsShellPath(value);
  if (value === '~') value = os.homedir();
  else if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) value = path.join(os.homedir(), value.slice(2));
  else if (/^file:\/\//.test(value)) value = fileURLToPath(value);
  return path.isAbsolute(value) ? path.resolve(value) : path.resolve(cwd, value);
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

async function readState(file: string): Promise<{ kind: 'missing' } | { kind: 'file'; data: Buffer } | { kind: 'skipped'; reason: NonNullable<CheckpointRecord['skipped']>; size: number }> {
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

/** Hash of the current content, null when the file is missing, undefined when it cannot be read. */
async function currentHash(file: string): Promise<string | null | undefined> {
  const state = await readState(file);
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
  const latest = new Map<string, string>();
  for (const record of records) if (!reverted.has(record.id)) latest.set(pathKey(record.path), record.id);
  return records.map((record) => ({
    ...record,
    relPath: relPath(record.path, cwd),
    reverted: reverted.has(record.id),
    latest: latest.get(pathKey(record.path)) === record.id,
  }));
}

function reply(ctx: ExtensionContext, nonce: string, value: ListReply | RevertReply): void {
  ctx.ui.notify(replyMessage(nonce, value), 'info');
}

function failure(code: ErrorReply['code'], message: string): ErrorReply {
  return { ok: false, code, message };
}

/** Only the newest unreverted checkpoint of a file can be reverted. */
async function revert(root: string, ctx: ExtensionContext, request: { path: string; force: boolean }, append: (data: RevertRecord) => void): Promise<RevertReply> {
  const list = listCheckpoints(ctx.sessionManager.getBranch(), ctx.cwd);
  // Records hold the path as pi resolved it (from pi's real cwd); accept the caller's spelling
  // through a symlinked parent too (macOS /var -> /private/var).
  const keys = new Set([pathKey(request.path)]);
  try {
    keys.add(pathKey(path.join(await realpath(path.dirname(request.path)), path.basename(request.path))));
  } catch {
    // Parent folder gone: only the literal path can match.
  }
  const target = [...list].reverse().find((cp) => cp.latest && keys.has(pathKey(cp.path)));
  if (!target) return failure('not-found', `no revertible checkpoint for ${request.path}`);
  if (target.skipped || (target.existed && !target.before)) return failure('not-revertible', `no snapshot was stored for ${target.relPath} (${target.skipped ?? 'missing'})`);
  const current = await currentHash(target.path);
  if (current === undefined) return failure('io', `cannot read ${target.relPath}`);
  if (current !== target.after && !request.force) return failure('conflict', `${target.relPath} changed after the checkpoint`);
  let restored: 'written' | 'deleted';
  try {
    if (target.existed && target.before) {
      const blob = blobPath(root, target);
      if (!blob) return failure('io', 'malformed checkpoint record');
      // A branch keeps records of changes made before it branched; their blobs go with the session that made them.
      const data = await readFile(blob).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        throw new Error(target.store === ctx.sessionManager.getSessionId() ? 'the old content is missing' : 'the old content was deleted with the session it was branched from');
      });
      if (sha256(data) !== target.before) return failure('io', `snapshot of ${target.relPath} is corrupted`);
      await mkdir(path.dirname(target.path), { recursive: true });
      await writeFile(target.path, data);
      restored = 'written';
    } else {
      await rm(target.path, { force: true });
      restored = 'deleted';
    }
  } catch (error) {
    return failure('io', `revert of ${target.relPath} failed: ${errorMessage(error)}`);
  }
  append({ v: 1, checkpointId: target.id, path: target.path, timestamp: new Date().toISOString() });
  return { ok: true, checkpoint: { ...target, reverted: true, latest: false }, restored };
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

  pi.on('tool_call', async (event, ctx) => {
    if (!root || (event.toolName !== 'write' && event.toolName !== 'edit')) return;
    const input = event.input as { path?: unknown };
    if (typeof input.path !== 'string' || input.path === '') return;
    const file = resolveToolPath(input.path, ctx.cwd);
    const store = storeOf(ctx);
    const state = await readState(file);
    const snapshot: Pending = { toolCallId: event.toolCallId, tool: event.toolName, path: file, existed: state.kind !== 'missing', before: null, size: 0, binary: false, store };
    if (event.parentToolCallId) snapshot.parentToolCallId = event.parentToolCallId;
    if (state.kind === 'file') {
      snapshot.size = state.data.length;
      snapshot.binary = state.data.subarray(0, 8192).includes(0);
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
    const created: Array<Pick<CheckpointRecord, 'id' | 'path' | 'existed' | 'size' | 'binary' | 'skipped'>> = [];
    for (const [index, snap] of list.entries()) {
      const after = await currentHash(snap.path);
      const unchanged = snap.skipped ? await stampOf(snap.path) === snap.stamp : after === snap.before;
      if (unchanged) continue;
      const record: CheckpointRecord = {
        v: 1,
        id: index === 0 ? snap.toolCallId : `${snap.toolCallId}#${index}`,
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
      pi.appendEntry(CHECKPOINT_ENTRY, record);
      created.push({ id: record.id, path: record.path, existed: record.existed, size: record.size, binary: record.binary, ...(record.skipped ? { skipped: record.skipped } : {}) });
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
    description: 'nullcode internal: revert the last change of a file',
    handler: async (args, ctx) => {
      const [nonce = '', encoded = ''] = args.trim().split(/\s+/);
      if (!NONCE.test(nonce)) return;
      if (!root) return reply(ctx, nonce, failure('io', `${SESSIONS_DIR_ENV} is not set`));
      if (!ctx.isIdle()) return reply(ctx, nonce, failure('busy', 'stop the agent before reverting'));
      let request: { path: string; force: boolean };
      try {
        const value = decodeArg(encoded) as { path?: unknown; force?: unknown };
        if (typeof value.path !== 'string' || !path.isAbsolute(value.path)) throw new Error('path must be absolute');
        request = { path: value.path, force: value.force === true };
      } catch (error) {
        return reply(ctx, nonce, failure('invalid-argument', errorMessage(error)));
      }
      reply(ctx, nonce, await revert(root, ctx, request, (data) => pi.appendEntry(REVERT_ENTRY, data)));
    },
  });
}

/** The session's own instance keeps the blobs in its own data folder. */
export default createCheckpoints((ctx) => ctx.sessionManager.getSessionId());
