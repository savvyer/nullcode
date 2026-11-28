/** Temporary directories for tests, removed after the file's tests. */
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

/**
 * Creates a temporary directory and registers its removal after all tests of the file. Call it at
 * the top level of a test file: inside a hook, the removal would run right after that hook.
 * @param prefix Name prefix, e.g. `nullcode-files-`.
 * @returns The directory.
 */
export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
