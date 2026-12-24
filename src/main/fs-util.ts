/** No `electron` import, so tests can load this module. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PROCESS_ID } from '../shared/processes.ts';

/**
 * On Windows a rename onto a file fails while another process has it open (pi reading its
 * settings.json or models.json as nullcode rewrites it); the reader is done within milliseconds.
 */
const BUSY_CODES = ['EPERM', 'EACCES', 'EBUSY'];
const BUSY_WAITS_MS = [10, 20, 40, 80, 160, 320];

/** Whether a failed rename is worth another try after waiting `BUSY_WAITS_MS[attempt]`. */
export function isBusyRename(error: unknown, attempt: number, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && attempt < BUSY_WAITS_MS.length && BUSY_CODES.includes((error as NodeJS.ErrnoException).code ?? '');
}

/** @param mode File mode for new files (default 0o600: userData files are private). */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { mode });
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(temp, file);
        break;
      } catch (error) {
        if (!isBusyRename(error, attempt)) throw error;
        await new Promise((resolve) => setTimeout(resolve, BUSY_WAITS_MS[attempt]));
      }
    }
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

/** `writeFileAtomic` without yielding, for a read-modify-write that nothing in the process may interleave with. */
export function writeFileAtomicSync(file: string, data: string, mode = 0o600): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, data, { mode });
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(temp, file);
        break;
      } catch (error) {
        if (!isBusyRename(error, attempt)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BUSY_WAITS_MS[attempt]);
      }
    }
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

export async function readJson(file: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch {
    // Missing or unreadable: callers fall back to defaults.
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Corrupt file (interrupted write by another program): treat as missing.
    return undefined;
  }
}

export { isRecord } from '../shared/guards.ts';

/** As git decides it: a NUL byte near the start. */
export const isBinary = (data: Uint8Array): boolean => data.subarray(0, 8192).includes(0);

/** Comparison key of a path: resolved, and case-folded on Windows like pi's `pathsEqual`. */
export function pathKey(file: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.win32.resolve(file).toLowerCase() : path.posix.resolve(file);
}

/** Whether two paths have the same `pathKey` (lexical; case-folded on Windows). */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform);
}

/**
 * The home folder as pi and git report paths in it: without links and, on Windows, short names
 * (`RUNNER~1`), which only the native `realpath` resolves, as the one of `fs/promises` does.
 */
export function homeFolder(): string {
  const home = os.homedir();
  try {
    return realpathSync.native(home);
  } catch {
    // It need not exist (a service user).
    return home;
  }
}

/**
 * Reports whether `child` is `parent` or inside it (lexically; resolve symlinks first when needed).
 * Case-insensitive on Windows, like pi's `isPathWithin`.
 */
export function isPathInside(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const p = pathKey(parent, platform);
  const c = pathKey(child, platform);
  if (c === p) return true;
  return c.startsWith(p.endsWith(api.sep) ? p : p + api.sep);
}

/** A log `processLogFile` names in `sessionsDir`. */
export function isProcessLog(sessionsDir: string, file: string): boolean {
  const resolved = path.resolve(file);
  const dir = path.dirname(resolved);
  return resolved.endsWith('.log') && PROCESS_ID.test(path.basename(resolved, '.log')) && path.basename(dir) === 'processes' && samePath(path.dirname(path.dirname(dir)), sessionsDir);
}

/**
 * Whether a path is a subagent transcript: exactly `<sessionsDir>/<session id>/subagents/<name>.jsonl`
 * (`subagentsDir`, src/main/session-paths.ts).
 */
export function isSubagentFile(sessionsDir: string, file: string): boolean {
  const dir = path.dirname(path.resolve(file));
  return file.endsWith('.jsonl') && path.basename(dir) === 'subagents' && samePath(path.dirname(path.dirname(dir)), sessionsDir);
}
