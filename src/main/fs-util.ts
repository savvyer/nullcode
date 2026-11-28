/**
 * Small filesystem helpers shared by the main-process stores (no `electron` import).
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Writes a file atomically: a temp file in the same directory, then rename.
 * @param file Target path; parent directories are created.
 * @param data Content.
 * @param mode File mode for new files (default 0o600: userData files are private).
 */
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

/**
 * Reads and parses a JSON file.
 * @param file Path.
 * @returns The parsed value, or undefined when the file is missing or not valid JSON.
 */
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

/** Plain-object check for parsed JSON. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Comparison key of a path: resolved, and case-folded on Windows like pi's `pathsEqual`.
 * @param file A path.
 * @param platform Target platform (path rules and case folding).
 * @returns The key; equal keys name the same path.
 */
export function pathKey(file: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? path.win32.resolve(file).toLowerCase() : path.posix.resolve(file);
}

/**
 * Reports whether `child` is `parent` or inside it (lexically; resolve symlinks first when needed).
 * Case-insensitive on Windows, like pi's `isPathWithin`.
 * @param parent Absolute directory.
 * @param child Absolute path.
 */
export function isPathInside(parent: string, child: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const p = pathKey(parent, platform);
  const c = pathKey(child, platform);
  if (c === p) return true;
  return c.startsWith(p.endsWith(api.sep) ? p : p + api.sep);
}
