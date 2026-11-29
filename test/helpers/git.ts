/** Real git repositories for tests; test/setup.ts gives git a test identity and no machine config. */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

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
