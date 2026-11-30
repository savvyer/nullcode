/**
 * Importing this module keeps git off the machine's config
 * (Git for Windows' `core.autocrlf`, a developer's hooks or signing): in this process, for the
 * tests and the app code under test, and through `GIT_ENV` for pi's children (helpers/harness.ts).
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(import.meta.dirname, '..', 'fixtures', 'gitconfig') };
Object.assign(process.env, GIT_ENV);

export function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

export async function makeRepo(dir: string): Promise<string> {
  await mkdir(path.join(dir, 'sub'), { recursive: true });
  gitSync(dir, 'init', '-q', '-b', 'main');
  await writeFile(path.join(dir, 'AGENTS.md'), '# rules\n');
  await writeFile(path.join(dir, 'sub', 'a.txt'), 'a\n');
  gitSync(dir, 'add', '.');
  gitSync(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
