/** Real git repositories for tests, with a fixed identity and no user or system config. */
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

/** Runs git with a fixed identity and no user or system config. */
export function gitSync(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=nullcode-test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(cwd, 'no-global'), GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

/** A repository on `main` with one commit, its AGENTS.md and a subfolder. */
export async function makeRepo(dir: string): Promise<string> {
  await mkdir(path.join(dir, 'sub'), { recursive: true });
  gitSync(dir, 'init', '-q', '-b', 'main');
  // The app's own git calls read the system config too: Git for Windows sets core.autocrlf, which
  // would check files out with CRLF. Repository config wins, so files keep their bytes everywhere.
  gitSync(dir, 'config', 'core.autocrlf', 'false');
  await writeFile(path.join(dir, 'AGENTS.md'), '# rules\n');
  await writeFile(path.join(dir, 'sub', 'a.txt'), 'a\n');
  gitSync(dir, 'add', '.');
  gitSync(dir, 'commit', '-q', '-m', 'init');
  return dir;
}
