/**
 * Real git repositories for tests. Importing this module keeps git off the machine's config
 * (Git for Windows' `core.autocrlf`, a developer's hooks or signing): in this process, for the
 * tests and the app code under test, and through `GIT_ENV` for pi's children (helpers/harness.ts).
 */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** No system config; the fixture as global config, with the test identity. */
export const GIT_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(import.meta.dirname, '..', 'fixtures', 'gitconfig') };
Object.assign(process.env, GIT_ENV);

/** Runs git in a folder and returns its trimmed output. */
export function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/** A repository on `main` with one commit, its AGENTS.md and a subfolder. */
export async function makeRepo(dir: string): Promise<string> {
  await mkdir(path.join(dir, 'sub'), { recursive: true });
  gitSync(dir, 'init', '-q', '-b', 'main');
  await writeFile(path.join(dir, 'AGENTS.md'), '# rules\n');
  await writeFile(path.join(dir, 'sub', 'a.txt'), 'a\n');
  gitSync(dir, 'add', '.');
  gitSync(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
