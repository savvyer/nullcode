import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { gitSync, makeRepo } from './helpers/git.ts';
import { tempDir } from './helpers/temp.ts';

test('a repeated review sees only what changed since its snapshot, new files included', { skip: process.platform === 'win32' && 'POSIX shell syntax' }, async () => {
  const tmp = await tempDir('nullcode-prompts-');
  for (const name of ['code-review', 'simplify', 'security-review']) {
    const text = await readFile(path.join(import.meta.dirname, '..', 'pi-package', 'prompts', `${name}.md`), 'utf8');
    const snapshot = /```sh\n([\s\S]*?)\n```/.exec(text)![1]!;
    const diff = /`(t=[^`]*git diff <sha>[^`]*)`/.exec(text)![1]!;
    const repo = await makeRepo(path.join(tmp, name));
    const sh = (command: string) => execFileSync('sh', ['-c', command], { cwd: repo, encoding: 'utf8' }).trim();
    await writeFile(path.join(repo, 'new.txt'), 'new\n');
    const again = diff.replace('<sha>', sh(snapshot));
    assert.equal(sh(again), '', `${name}: nothing changed`);
    await writeFile(path.join(repo, 'later.txt'), 'later\n');
    await writeFile(path.join(repo, 'new.txt'), 'edited\n');
    assert.deepEqual(sh(again).match(/^diff --git .*/gm), ['diff --git a/later.txt b/later.txt', 'diff --git a/new.txt b/new.txt'], name);
    assert.equal(gitSync(repo, 'diff', '--cached', '--name-only'), '', `${name}: the index is untouched`);
  }
});
