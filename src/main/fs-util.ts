/** No `electron` import, so tests can load this module. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** @param mode File mode for new files (default 0o600: userData files are private). */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { mode });
    await rename(temp, file);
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
    renameSync(temp, file);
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

/** Comparison key of a path: resolved, and case-folded on Windows like pi's `pathsEqual`. */
export function pathKey(file: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.win32.resolve(file).toLowerCase() : path.posix.resolve(file);
}

/** Whether two paths have the same `pathKey` (lexical; case-folded on Windows). */
export function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  return pathKey(a, platform) === pathKey(b, platform);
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

/**
 * Whether a path is a subagent transcript: exactly `<sessionsDir>/<session id>/subagents/<name>.jsonl`
 * (`subagentsDir`, src/main/session-paths.ts).
 */
export function isSubagentFile(sessionsDir: string, file: string): boolean {
  const dir = path.dirname(path.resolve(file));
  return file.endsWith('.jsonl') && path.basename(dir) === 'subagents' && samePath(path.dirname(path.dirname(dir)), sessionsDir);
}
