import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

/** Call it at the top level of a test file: inside a hook, the removal would run right after that hook. */
export async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  // The pi that lists a folder's commands is not waited for (src/main/pi/commands.ts), and Windows
  // does not remove a folder that a process still uses.
  after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
