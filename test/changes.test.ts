import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { toResult } from '../src/main/api.ts';
import { ChangesService, parseGitDiff, type ChangesFolder } from '../src/main/changes.ts';
import { gitRaw } from '../src/main/worktrees.ts';
import type { FileChange } from '../src/shared/changes.ts';
import type { CheckpointInfo } from '../src/shared/checkpoints.ts';
import { AppFailure } from '../src/shared/errors.ts';
import { gitSync, makeRepo } from './helpers/git.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await realpath(await tempDir('nullcode-changes-'));

function serviceIn(cwd: string, more: { checkpoints?: CheckpointInfo[]; old?: Record<string, string>; busy?: () => boolean } & Partial<ChangesFolder> = {}): ChangesService {
  const { checkpoints = [], old = {}, busy = () => false, ...folder } = more;
  return new ChangesService({
    folderOf: () => ({ cwd, git: (dir, args, input) => gitRaw(dir, args, { input }), confined: null, ...folder }),
    requireIdle: () => { if (busy()) throw new AppFailure('busy', 'busy'); },
    checkpoints: {
      list: async () => checkpoints,
      content: async (_s, id) => (id in old ? { text: old[id]!, binary: false, size: 1, existed: true } : { text: null, binary: false, size: 0, existed: false }),
    },
  });
}

const brief = (files: FileChange[]) => files.map((f) => [f.path, f.status, f.add, f.del]);
const numbers = (n: number) => Array.from({ length: n }, (_, i) => `${i + 1}`);
const write = (dir: string, name: string, lines: string[]) => writeFile(path.join(dir, name), lines.join('\n') + '\n');

test('git scopes: unstaged with new files, staged with renames, and the branch', async () => {
  const repo = await makeRepo(path.join(tmp, 'scopes'));
  // Settings of the user that change the format.
  for (const [key, value] of [['diff.noprefix', 'true'], ['color.ui', 'always'], ['diff.context', '0'], ['diff.suppressBlankEmpty', 'true']] as const) gitSync(repo, 'config', key, value);
  gitSync(repo, 'checkout', '-q', '-b', 'feat/x');
  await write(repo, 'committed.txt', ['on the branch']);
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-q', '-m', 'one');
  // git quotes it in a patch; Windows has no such names.
  const odd = process.platform === 'win32' ? 'имя с пробелом.md' : 'имя с "кавычкой".md';
  gitSync(repo, 'mv', 'AGENTS.md', odd);
  await write(repo, 'sub/a.txt', ['b', '-- not a header', '']);
  await write(repo, 'new file.txt', ['1', '2']);
  await writeFile(path.join(repo, 'blob.bin'), Buffer.from([1, 0, 2]));
  await mkdir(path.join(repo, 'nested'));
  gitSync(path.join(repo, 'nested'), 'init', '-q');
  const changes = serviceIn(path.join(repo, 'sub'));

  const unstaged = await changes.list('s', 'unstaged');
  assert.deepEqual(brief(unstaged.files), [['../blob.bin', 'added', 0, 0], ['../new file.txt', 'added', 2, 0], ['a.txt', 'modified', 3, 1]]);
  assert.deepEqual(unstaged.files.map((f) => [f.untracked, f.note]), [[true, 'binary'], [true, null], [false, null]]);
  assert.equal(unstaged.files[2]!.file, path.join(repo, 'sub', 'a.txt'));
  assert.deepEqual(unstaged.files[2]!.hunks[0]!.lines.map((l) => l.kind + l.text), ['dela', 'addb', 'add-- not a header', 'add']);

  const [renamed] = (await changes.list('s', 'staged')).files;
  assert.deepEqual([renamed!.status, renamed!.oldPath, renamed!.path], ['renamed', '../AGENTS.md', `../${odd}`]);

  const branch = await changes.list('s', 'branch');
  assert.equal(branch.base, 'main');
  assert.deepEqual(branch.files.map((f) => f.path).sort(), ['../blob.bin', '../committed.txt', '../new file.txt', `../${odd}`, 'a.txt'].sort());

  await changes.apply('s', 'unstage', [renamed!.id]);
  assert.equal(gitSync(repo, 'diff', '--cached', '--name-only'), '', 'both names of a renamed file leave the index');
  gitSync(repo, 'checkout', '-q', '-f', 'main');
  assert.deepEqual([(await changes.list('s', 'branch')).base, (await changes.list('s', 'branch')).files], [null, []], 'the default branch has only its remote to compare with');
});

test('files and single hunks are staged, unstaged and discarded', async () => {
  const repo = await makeRepo(path.join(tmp, 'apply'));
  const old = numbers(30);
  await write(repo, 'n.txt', old);
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-q', '-m', 'numbers');
  const both = old.with(1, 'two').with(27, 'twenty-eight');
  await writeFile(path.join(repo, 'n.txt'), both.join('\n'));
  let busy = false;
  const changes = serviceIn(repo, { busy: () => busy });
  const hunks = async (scope: 'unstaged' | 'staged') => (await changes.list('s', scope)).files.find((f) => f.path === 'n.txt')?.hunks ?? [];

  const [first, second] = await hunks('unstaged');
  await changes.apply('s', 'stage', ['n.txt'], first!.id!);
  assert.equal(gitSync(repo, 'show', ':n.txt'), old.with(1, 'two').join('\n'));
  assert.deepEqual((await hunks('unstaged')).map((h) => h.id), [second!.id]);
  await changes.apply('s', 'unstage', ['n.txt'], (await hunks('staged'))[0]!.id!);
  assert.deepEqual(await hunks('staged'), []);

  busy = true;
  const refused = await toResult(() => changes.apply('s', 'discard', ['n.txt'], second!.id!));
  assert.equal(!refused.ok && refused.error.code, 'busy');
  busy = false;
  await changes.apply('s', 'discard', ['n.txt'], second!.id!);
  assert.equal(await readFile(path.join(repo, 'n.txt'), 'utf8'), old.with(1, 'two').join('\n') + '\n', 'the missing newline was part of the hunk');
  const stale = await toResult(() => changes.apply('s', 'discard', ['n.txt'], second!.id!));
  assert.equal(!stale.ok && stale.error.code, 'conflict');

  await write(repo, 'new.txt', ['x']);
  await write(repo, '*.txt', ['not a pattern']).catch(() => {});
  await rm(path.join(repo, 'AGENTS.md'));
  await changes.apply('s', 'stage', ['new.txt']);
  assert.deepEqual(brief((await changes.list('s', 'staged')).files), [['new.txt', 'added', 1, 0]]);
  await changes.apply('s', 'unstage', ['new.txt']);
  const outside = await toResult(() => changes.apply('s', 'discard', ['sub/a.txt']));
  assert.equal(!outside.ok && outside.error.code, 'conflict', 'only what the list has');
  await changes.apply('s', 'discard', ['new.txt', 'AGENTS.md', 'n.txt']);
  assert.equal(existsSync(path.join(repo, 'new.txt')), false);
  assert.equal(await readFile(path.join(repo, 'AGENTS.md'), 'utf8'), '# rules\n');
});

test('a merge conflict is listed without hunks and is neither discarded nor unstaged', async () => {
  const repo = await makeRepo(path.join(tmp, 'conflict'));
  gitSync(repo, 'checkout', '-q', '-b', 'other');
  await write(repo, 'AGENTS.md', ['other']);
  gitSync(repo, 'commit', '-q', '-a', '-m', 'other');
  gitSync(repo, 'checkout', '-q', '-b', 'mine', 'main');
  await write(repo, 'AGENTS.md', ['mine']);
  gitSync(repo, 'commit', '-q', '-a', '-m', 'mine');
  assert.throws(() => gitSync(repo, 'merge', 'other'));
  const changes = serviceIn(repo);
  for (const scope of ['unstaged', 'staged'] as const) assert.deepEqual(brief((await changes.list('s', scope)).files), [['AGENTS.md', 'conflict', 0, 0]], scope);
  assert.deepEqual(brief((await changes.list('s', 'branch')).files), [['AGENTS.md', 'modified', 5, 1]], 'against the base the file is what is on disk, markers and all');
  for (const action of ['discard', 'unstage'] as const) {
    const refused = await toResult(() => changes.apply('s', action, ['AGENTS.md']));
    assert.equal(!refused.ok && refused.error.code, 'conflict');
  }
  assert.equal(gitSync(repo, 'status', '--porcelain'), 'UU AGENTS.md');
});

test('a repository without commits, a folder without one, and a session without a project folder', async () => {
  const empty = path.join(tmp, 'empty');
  await mkdir(empty);
  gitSync(empty, 'init', '-q', '-b', 'main');
  await write(empty, 'a.txt', ['1']);
  const changes = serviceIn(empty);
  await changes.apply('s', 'stage', ['a.txt']);
  assert.deepEqual(brief((await changes.list('s', 'staged')).files), [['a.txt', 'added', 1, 0]]);
  await changes.apply('s', 'unstage', ['a.txt']);
  assert.equal((await changes.list('s', 'unstaged')).files[0]!.untracked, true);
  assert.equal((await serviceIn(tmp).list('s', 'unstaged')).available, false);
  assert.equal((await serviceIn(empty, { git: null }).list('s', 'unstaged')).available, false);
  const down = await toResult(() => serviceIn(empty, { git: async () => { throw new AppFailure('docker-unavailable', 'stopped'); } }).list('s', 'unstaged'));
  assert.equal(!down.ok && down.error.code, 'docker-unavailable', 'not the same as no repository');
});

test('the agent\'s edits of a file are one diff, from before the first to now', async () => {
  const dir = path.join(tmp, 'plain');
  await mkdir(dir);
  const cp = (id: string, name: string, more: Partial<CheckpointInfo> = {}) => ({ id, path: path.join(dir, name), existed: true, reverted: false, lastTurn: false, ...more }) as CheckpointInfo;
  await write(dir, 'a.txt', ['3']);
  await write(dir, 'made.txt', ['new']);
  await write(dir, 'same.txt', ['same']);
  const changes = serviceIn(dir, {
    checkpoints: [
      cp('a0', 'a.txt', { reverted: true }), cp('a1', 'a.txt'), cp('a2', 'a.txt', { lastTurn: true }), cp('m', 'made.txt', { existed: false }), cp('gone', 'gone.txt', { existed: false }),
      cp('s', 'same.txt'), cp('d', 'deleted.txt'), cp('big', 'made.txt.big', { skipped: 'too-large' }),
    ],
    old: { a0: '0\n', a1: '1\n', a2: '2\n', s: 'same\n', d: 'x\n', big: '' },
  });
  const session = await changes.list('s', 'session');
  assert.deepEqual(session.files.map((f) => [f.path, f.status, f.checkpoint, f.note]), [
    ['a.txt', 'modified', 'a1', null], ['deleted.txt', 'deleted', 'd', null], ['made.txt', 'added', 'm', null], ['made.txt.big', 'deleted', null, 'no-snapshot'],
  ]);
  assert.deepEqual(session.files[0]!.hunks[0]!.lines, [{ kind: 'del', text: '1' }, { kind: 'add', text: '3' }]);
  await write(dir, 'a.txt', ['four']);
  assert.equal((await changes.list('s', 'session')).files[0]!.hunks[0]!.lines[1]!.text, 'four', 'a kept diff goes when the file changes');
  assert.deepEqual((await changes.list('s', 'turn')).files.map((f) => [f.path, f.checkpoint]), [['a.txt', 'a2']]);
});

test('a sandbox\'s files are read only where they really are in its folders', { skip: process.platform === 'win32' && 'links need rights there' }, async () => {
  const repo = await makeRepo(path.join(tmp, 'confined'));
  const secret = path.join(tmp, 'secret.txt');
  await writeFile(secret, 'secret\n');
  await symlink(secret, path.join(repo, 'link.txt'));
  await symlink(tmp, path.join(repo, 'dir'));
  const checkpoints = [{ id: 'l', path: path.join(repo, 'link.txt'), existed: false, reverted: false }, { id: 'd', path: path.join(repo, 'dir', 'secret.txt'), existed: false, reverted: false }] as CheckpointInfo[];
  const changes = serviceIn(repo, { confined: [repo], checkpoints });
  for (const scope of ['session', 'unstaged'] as const) assert.equal(JSON.stringify(await changes.list('s', scope)).includes('secret\\n'), false);
  assert.deepEqual((await changes.list('s', 'session')).files.map((f) => f.note), ['unreadable', 'unreadable']);
  const outside = await toResult(() => changes.inside('s', secret));
  assert.equal(!outside.ok && outside.error.code, 'outside-project');
  assert.equal(await changes.inside('s', path.join(repo, 'link.txt')), path.join(repo, 'link.txt'));
});

test('a file added with -N is a new file: discarding deletes it', async () => {
  const repo = await makeRepo(path.join(tmp, 'intent'));
  await write(repo, 'later.txt', ['1']);
  gitSync(repo, 'add', '-N', 'later.txt');
  const changes = serviceIn(repo);
  assert.deepEqual((await changes.list('s', 'unstaged')).files.map((f) => [f.path, f.status, f.untracked]), [['later.txt', 'added', true]]);
  await changes.apply('s', 'discard', ['later.txt']);
  assert.equal(existsSync(path.join(repo, 'later.txt')), false);
  assert.equal(gitSync(repo, 'status', '--porcelain'), '');

  await rename(path.join(repo, 'AGENTS.md'), path.join(repo, 'moved.md'));
  gitSync(repo, 'add', '-N', 'moved.md');
  assert.deepEqual((await changes.list('s', 'unstaged')).files.map((f) => [f.path, f.status]), [['AGENTS.md', 'deleted'], ['moved.md', 'added']], 'each half can be staged');
});

test('a deletion is not undone over what took the place of the file', async () => {
  const repo = await makeRepo(path.join(tmp, 'taken'));
  const changes = serviceIn(repo);
  const refused = async () => {
    const r = await toResult(() => changes.apply('s', 'discard', ['sub/a.txt']));
    return !r.ok && r.error.code;
  };
  const file = path.join(repo, 'sub', 'a.txt');
  await rm(file);
  await mkdir(file);
  await write(file, 'kept.txt', ['1']);
  assert.equal(await refused(), 'conflict');
  assert.equal(await readFile(path.join(file, 'kept.txt'), 'utf8'), '1\n');
  await rename(path.join(repo, 'sub'), path.join(repo, 'elsewhere'));
  await writeFile(path.join(repo, 'sub'), 'mine');
  assert.equal(await refused(), 'conflict');
  await rename(path.join(repo, 'sub'), path.join(repo, 'mine'));
  await changes.apply('s', 'discard', ['sub/a.txt']);
  assert.equal(await readFile(file, 'utf8'), 'a\n');
});

test('patch parsing: files without hunks and changed modes', () => {
  const [mode, empty, both] = parseGitDiff([
    'diff --git a/run me.sh b/run me.sh', 'old mode 100644', 'new mode 100755',
    'diff --git a/e b/e', 'new file mode 100644', 'index 0000000..e69de29',
    'diff --git a/s b/s', 'old mode 100644', 'new mode 100755', 'index 1..2', '--- a/s', '+++ b/s', '@@ -1 +1 @@ fn()', '-diff --git a', '+@ b', '',
  ].join('\n'));
  assert.deepEqual([mode!.path, mode!.status, empty!.path, empty!.status], ['run me.sh', 'modified', 'e', 'added']);
  const typed = parseGitDiff([
    'diff --git a/f b/f', 'deleted file mode 100644', '--- a/f', '+++ /dev/null', '@@ -1 +0,0 @@', '-a',
    'diff --git a/f b/f', 'new file mode 120000', '--- /dev/null', '+++ b/f', '@@ -0,0 +1 @@', '+g', '\\ No newline at end of file', '',
  ].join('\n'));
  assert.deepEqual(typed.map((f) => [f.path, f.status, f.hunks.map((h) => h.id), f.patches.size]), [['f', 'modified', [null, null], 0]], 'a file that became a link');
  assert.equal(both!.hunks[0]!.section, 'fn()');
  assert.equal(both!.patches.get(both!.hunks[0]!.id!), 'diff --git a/s b/s\nindex 1..2\n--- a/s\n+++ b/s\n@@ -1 +1 @@ fn()\n-diff --git a\n+@ b\n');
});
