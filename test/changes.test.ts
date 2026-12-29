import assert from 'node:assert/strict';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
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

function serviceIn(cwd: string, more: { checkpoints?: CheckpointInfo[]; old?: Record<string, string> } & Partial<ChangesFolder> = {}): ChangesService {
  const { checkpoints = [], old = {}, ...folder } = more;
  return new ChangesService({
    folderOf: () => ({ cwd, git: (dir, args) => gitRaw(dir, args), confined: null, ...folder }),
    checkpoints: {
      list: async () => checkpoints,
      content: async (_s, id) => (id in old ? { text: old[id]!, binary: false, existed: true } : { text: null, binary: false, existed: false }),
    },
  });
}

const brief = (files: FileChange[]) => files.map((f) => [f.path, f.status, f.add, f.del]);
const write = (dir: string, name: string, lines: string[]) => writeFile(path.join(dir, name), lines.join('\n') + '\n');

test('a diff has renamed, new, nested and odd files, whatever git is set to', async () => {
  const repo = await makeRepo(path.join(tmp, 'scopes'));
  // Settings of the user that change the format.
  for (const [key, value] of [['diff.noprefix', 'true'], ['color.ui', 'always'], ['diff.context', '0'], ['diff.suppressBlankEmpty', 'true'], ['log.showSignature', 'true']] as const) gitSync(repo, 'config', key, value);
  // git quotes it in a patch; Windows has no such names.
  const odd = process.platform === 'win32' ? 'имя с пробелом.md' : 'имя с "кавычкой".md';
  gitSync(repo, 'mv', 'AGENTS.md', odd);
  await write(repo, 'sub/a.txt', ['b', '-- not a header', '']);
  await write(repo, 'new file.txt', ['1', '2']);
  await writeFile(path.join(repo, 'blob.bin'), Buffer.from([1, 0, 2]));
  await mkdir(path.join(repo, 'nested'));
  gitSync(path.join(repo, 'nested'), 'init', '-q');
  const { files } = await serviceIn(path.join(repo, 'sub')).list('s', 'uncommitted');
  assert.deepEqual(brief(files), [['../blob.bin', 'added', 0, 0], ['../nested', 'added', 0, 0], ['../new file.txt', 'added', 2, 0], [`../${odd}`, 'renamed', 0, 0], ['a.txt', 'modified', 3, 1]]);
  assert.deepEqual([files[0]!.note, files[1]!.note, files[3]!.oldPath, files[4]!.file], ['binary', 'repository', '../AGENTS.md', path.join(repo, 'sub', 'a.txt')]);
  assert.deepEqual(files[4]!.hunks[0]!.lines.map((l) => l.kind + l.text), ['dela', 'addb', 'add-- not a header', 'add']);
});

test('a submodule taken out of git but left on disk is listed once', async () => {
  const repo = await makeRepo(path.join(tmp, 'submodule'));
  const inner = await makeRepo(path.join(repo, 'inner'));
  gitSync(repo, 'update-index', '--add', '--cacheinfo', `160000,${gitSync(inner, 'rev-parse', 'HEAD').trim()},inner`);
  gitSync(repo, 'commit', '-q', '-m', 'submodule');
  gitSync(repo, 'rm', '-q', '--cached', 'inner');
  const { files } = await serviceIn(repo).list('s', 'uncommitted');
  assert.deepEqual(files.map((f) => [f.id, f.file, f.status, f.note]), [['inner', inner, 'added', 'repository']]);
});

test('uncommitted changes, another branch and single commits', async () => {
  const repo = await makeRepo(path.join(tmp, 'refs'));
  gitSync(repo, 'checkout', '-q', '-b', 'feat/a');
  await write(repo, 'a.txt', ['1']);
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-q', '-m', 'add a: "one"');
  gitSync(repo, 'checkout', '-q', '-b', 'feat/b');
  await write(repo, 'a.txt', ['1', '2']);
  gitSync(repo, 'commit', '-q', '-a', '-m', 'two');
  gitSync(repo, 'update-ref', 'refs/remotes/origin/main', 'main');
  gitSync(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
  await write(repo, 'staged.txt', ['s']);
  gitSync(repo, 'add', 'staged.txt');
  await write(repo, 'new.txt', ['n']);
  gitSync(repo, 'rm', '-q', '--cached', 'AGENTS.md');
  const changes = serviceIn(repo);

  assert.deepEqual(brief((await changes.list('s', 'uncommitted')).files), [['AGENTS.md', 'added', 1, 0], ['new.txt', 'added', 1, 0], ['staged.txt', 'added', 1, 0]], 'staged, not staged and new files, each once');
  const against = await changes.list('s', 'branch', 'refs/heads/feat/a');
  assert.equal(against.base?.name, 'feat/a');
  assert.deepEqual(brief(against.files).filter(([name]) => name === 'a.txt'), [['a.txt', 'modified', 1, 0]], 'only what came after that branch');
  assert.equal((await changes.list('s', 'branch', 'refs/heads/gone')).base, null);

  const refs = (await changes.refs('s'))!;
  assert.deepEqual(refs.branches.map((b) => b.name).sort(), ['feat/a', 'feat/b', 'main', 'origin/main']);
  assert.equal(refs.branches.at(-1)!.name, 'origin/main', 'remote ones last');
  assert.equal(refs.base?.ref, 'refs/heads/main');
  assert.deepEqual(refs.commits.map((c) => [c.subject, c.own]), [['two', true], ['add a: "one"', true], ['init', false]]);
  assert.deepEqual((await changes.refs('s', 'refs/heads/feat/a'))!.commits.map((c) => c.own), [true, false, false]);

  assert.equal(await changes.text('s', 'commit', 'a.txt', refs.commits[1]!.sha), '1\n', 'as it was in that commit');
  assert.equal(await changes.text('s', 'uncommitted', 'new.txt'), 'n\n');
  assert.deepEqual([await changes.text('s', 'uncommitted', '../plain.txt'), await changes.text('s', 'session', '/etc/hosts'), await changes.text('s', 'commit', 'gone')], [null, null, null], 'only files of the repository or the session');
  const last = await changes.list('s', 'commit');
  assert.deepEqual([last.commit?.subject, brief(last.files)], ['two', [['a.txt', 'modified', 1, 0]]], 'the last one when none is chosen; the working tree is left out');
  const first = await changes.list('s', 'commit', refs.commits.at(-1)!.sha);
  assert.deepEqual(first.files.map((f) => f.status), ['added', 'added'], 'a first commit has no parent');
  gitSync(repo, 'checkout', '-q', '-f', 'main');
  assert.equal((await changes.list('s', 'branch')).base?.name, 'origin/main', 'the default branch is compared with its remote');
  gitSync(repo, 'merge', '-q', '--no-ff', '-m', 'merged', 'feat/b');
  assert.deepEqual(brief((await changes.list('s', 'commit')).files), [['a.txt', 'added', 2, 0]], 'a merge shows what it brought');
  assert.equal(await serviceIn(tmp).refs('s'), null);
});

test('a merge conflict is shown as it is on disk, markers and all', async () => {
  const repo = await makeRepo(path.join(tmp, 'conflict'));
  gitSync(repo, 'checkout', '-q', '-b', 'other');
  await write(repo, 'AGENTS.md', ['other']);
  gitSync(repo, 'commit', '-q', '-a', '-m', 'other');
  gitSync(repo, 'checkout', '-q', '-b', 'mine', 'main');
  await write(repo, 'AGENTS.md', ['mine']);
  gitSync(repo, 'commit', '-q', '-a', '-m', 'mine');
  assert.throws(() => gitSync(repo, 'merge', 'other'));
  assert.deepEqual(brief((await serviceIn(repo).list('s', 'branch')).files), [['AGENTS.md', 'modified', 5, 1]]);
  assert.deepEqual(brief((await serviceIn(repo).list('s', 'uncommitted')).files), [['AGENTS.md', 'modified', 4, 0]]);
});

test('a repository without commits, a folder without one, and a session without a project folder', async () => {
  const empty = path.join(tmp, 'empty');
  await mkdir(empty);
  gitSync(empty, 'init', '-q', '-b', 'main');
  await write(empty, 'a.txt', ['1']);
  const changes = serviceIn(empty);
  for (const scope of ['branch', 'uncommitted'] as const) assert.deepEqual(brief((await changes.list('s', scope)).files), [['a.txt', 'added', 1, 0]], scope);
  gitSync(empty, 'add', 'a.txt');
  assert.deepEqual(brief((await changes.list('s', 'uncommitted')).files), [['a.txt', 'added', 1, 0]], 'staged');
  assert.deepEqual([(await changes.list('s', 'commit')).commit, await changes.refs('s')], [null, { branches: [], base: null, commits: [] }]);
  assert.equal((await serviceIn(tmp).list('s', 'uncommitted')).scope, 'session');
  assert.equal((await serviceIn(empty, { git: null }).list('s', 'uncommitted')).scope, 'session');
  const down = await toResult(() => serviceIn(empty, { git: async () => { throw new AppFailure('docker-unavailable', 'stopped'); } }).list('s', 'uncommitted'));
  assert.equal(!down.ok && down.error.code, 'docker-unavailable', 'not the same as no repository');
});

test('the agent\'s edits of a file are one diff, from before the first to now', async () => {
  const dir = path.join(tmp, 'plain');
  await mkdir(dir);
  const cp = (id: string, name: string, more: Partial<CheckpointInfo> = {}) => ({ id, path: path.join(dir, name), existed: true, reverted: false, ...more }) as CheckpointInfo;
  await write(dir, 'a.txt', ['3']);
  await write(dir, 'made.txt', ['new']);
  await write(dir, 'same.txt', ['same']);
  const changes = serviceIn(dir, {
    checkpoints: [
      cp('a0', 'a.txt', { reverted: true }), cp('a1', 'a.txt'), cp('a2', 'a.txt'), cp('m', 'made.txt', { existed: false }), cp('gone', 'gone.txt', { existed: false }),
      cp('s', 'same.txt'), cp('d', 'deleted.txt'), cp('big', 'made.txt.big', { skipped: 'too-large' }),
    ],
    old: { a0: '0\n', a1: '1\n', a2: '2\n', s: 'same\n', d: 'x\n', big: '' },
  });
  const session = await changes.list('s', 'session');
  assert.deepEqual(session.files.map((f) => [f.path, f.status, f.checkpoint, f.note]), [
    ['a.txt', 'modified', 'a1', null], ['deleted.txt', 'deleted', 'd', null], ['made.txt', 'added', 'm', null], ['made.txt.big', 'deleted', null, 'no-snapshot'],
  ]);
  assert.deepEqual(session.files[0]!.hunks[0]!.lines, [{ kind: 'del', text: '1' }, { kind: 'add', text: '3' }]);
  await writeFile(path.join(dir, 'same.txt'), 'same');
  const newline = (await changes.list('s', 'session')).files.find((f) => f.path === 'same.txt');
  assert.deepEqual(newline?.hunks[0]!.lines, [{ kind: 'del', text: 'same' }, { kind: 'add', text: 'same', noEol: true }], 'only the last newline is gone');
  await write(dir, 'a.txt', ['four']);
  assert.equal((await changes.list('s', 'session')).files[0]!.hunks[0]!.lines[1]!.text, 'four', 'a kept diff goes when the file changes');
});

test('a sandbox\'s files are read only where they really are in its folders', { skip: process.platform === 'win32' && 'links need rights there' }, async () => {
  const repo = await makeRepo(path.join(tmp, 'confined'));
  const secret = path.join(tmp, 'secret.txt');
  await writeFile(secret, 'secret\n');
  await symlink(secret, path.join(repo, 'link.txt'));
  await symlink(tmp, path.join(repo, 'dir'));
  const checkpoints = [{ id: 'l', path: path.join(repo, 'link.txt'), existed: false, reverted: false }, { id: 'd', path: path.join(repo, 'dir', 'secret.txt'), existed: false, reverted: false }] as CheckpointInfo[];
  const changes = serviceIn(repo, { confined: [repo], checkpoints });
  for (const scope of ['session', 'uncommitted'] as const) assert.equal(JSON.stringify(await changes.list('s', scope)).includes('secret\\n'), false);
  assert.deepEqual((await changes.list('s', 'session')).files.map((f) => f.note), ['unreadable', 'unreadable']);
  const outside = await toResult(() => changes.inside('s', secret));
  assert.equal(!outside.ok && outside.error.code, 'outside-project');
  assert.equal(await changes.inside('s', path.join(repo, 'link.txt')), path.join(repo, 'link.txt'));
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
  assert.deepEqual(typed[0]!.hunks[1]!.lines, [{ kind: 'add', text: 'g', noEol: true }]);
  assert.deepEqual(typed.map((f) => [f.path, f.status, f.hunks.length]), [['f', 'modified', 2]], 'a file that became a link');
  assert.equal(both!.hunks[0]!.section, 'fn()');
});
