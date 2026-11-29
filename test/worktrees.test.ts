/** Session worktrees: names, the decision rule, the agent's prompt, and the store with real git (add, map, remove). */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildPiArgs, worktreePrompt } from '../src/main/pi/launch.ts';
import { gitInfo, WorktreeStore } from '../src/main/worktrees.ts';
import { onOtherBranch, wantsWorktree, worktreeName, type GitInfo } from '../src/shared/worktrees.ts';
import { gitSync, makeRepo } from './helpers/git.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await realpath(await tempDir('nullcode-worktrees-'));

test('worktree names come from the first prompt plus a random suffix', () => {
  assert.equal(worktreeName('Fix the login form, please!', '3fa9c1'), 'fix-the-login-form-3fa9c1');
  assert.equal(worktreeName('Почини форму входа', '3fa9c1'), '3fa9c1');
  assert.equal(worktreeName('a'.repeat(80), '3fa9c1'), `${'a'.repeat(40)}-3fa9c1`);
});

test('a session gets a worktree when asked, or when the checkout is on another branch', () => {
  const on = (o: Partial<GitInfo>): GitInfo => ({ root: '/r', hasCommits: true, branch: 'main', defaultBranch: 'main', ...o });
  assert.equal(wantsWorktree(true, on({})), true);
  assert.equal(wantsWorktree(false, on({})), false);
  assert.equal(wantsWorktree(false, on({ branch: 'feat/x' })), true);
  assert.equal(wantsWorktree(false, on({ branch: null })), true, 'a detached HEAD counts as another branch');
  assert.equal(wantsWorktree(false, on({ branch: 'feat/x', defaultBranch: null })), false, 'no default branch to compare with');
  assert.equal(wantsWorktree(true, on({ hasCommits: false })), false);
  assert.equal(wantsWorktree(true, on({ root: null })), false);
  assert.equal(onOtherBranch(on({ branch: 'feat/x' })), true);
});

test('the agent of a worktree session is told where it works', () => {
  const spec = { kind: 'project' as const, cwd: '/data/worktrees/x1', model: { provider: 'p', id: 'm', level: 'off' as const }, session: null, sessionDir: '/s', trust: 'none' as const, codemode: false, extensions: [] };
  assert.equal(buildPiArgs(spec).includes('--append-system-prompt'), false);
  const args = buildPiArgs({ ...spec, worktree: { root: spec.cwd, branch: 'nullcode/x1', project: '/r' } });
  const text = args[args.indexOf('--append-system-prompt') + 1]!;
  assert.equal(text, worktreePrompt({ branch: 'nullcode/x1', project: '/r' }, spec.cwd));
  assert.match(text, /nullcode\/x1/);
  assert.match(text, /main checkout is \/r/);
});

test('git in tests reads no machine config (test/setup.ts)', async () => {
  const repo = await makeRepo(path.join(tmp, 'isolated'));
  // Git for Windows sets core.autocrlf in its system config; a developer may set anything globally.
  const outside = gitSync(repo, 'config', '--show-scope', '--list').split('\n').filter((line) => !line.startsWith('local\t'));
  assert.deepEqual(outside.map((line) => line.split('=')[0]).sort(), ['global\tcommit.gpgsign', 'global\tinit.defaultbranch', 'global\tuser.email', 'global\tuser.name'], 'only the test identity from test/setup.ts');
  assert.equal(await readFile(path.join(repo, 'sub', 'a.txt'), 'utf8'), 'a\n');
});

test('gitInfo reads the current and default branch', async () => {
  const plain = path.join(tmp, 'plain');
  await mkdir(plain);
  assert.deepEqual(await gitInfo(plain), { root: null, hasCommits: false, branch: null, defaultBranch: null });
  const empty = path.join(tmp, 'empty');
  await mkdir(empty);
  gitSync(empty, 'init', '-q', '-b', 'main');
  assert.deepEqual(await gitInfo(empty), { root: empty, hasCommits: false, branch: 'main', defaultBranch: null });
  const repo = await makeRepo(path.join(tmp, 'info'));
  assert.deepEqual(await gitInfo(path.join(repo, 'sub')), { root: repo, hasCommits: true, branch: 'main', defaultBranch: 'main' });
  gitSync(repo, 'switch', '-q', '-c', 'feat/other');
  assert.deepEqual(await gitInfo(repo), { root: repo, hasCommits: true, branch: 'feat/other', defaultBranch: 'main' });
  // origin/HEAD names the default branch when it exists locally.
  gitSync(repo, 'tag', 'main');
  assert.equal((await gitInfo(repo)).defaultBranch, 'main', 'a tag called main does not hide the branch');
  gitSync(repo, 'branch', 'trunk', 'refs/heads/main');
  gitSync(repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  assert.equal((await gitInfo(repo)).defaultBranch, 'trunk');
});

test('the store makes worktrees in its own folder from the default branch, maps them back to the project, and never loses work', async () => {
  const repo = await makeRepo(path.join(tmp, 'add'));
  // Another agent's branch with a commit main does not have.
  gitSync(repo, 'switch', '-q', '-c', 'feat/other');
  await writeFile(path.join(repo, 'other.txt'), 'x\n');
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-q', '-m', 'other');
  const dir = path.join(tmp, 'userData', 'worktrees');
  const store = new WorktreeStore(dir);

  const cwd = await store.add(path.join(repo, 'sub'), repo, 'task-a1b2c3', 'main');
  assert.equal(cwd, path.join(dir, 'task-a1b2c3', 'sub'));
  assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(existsSync(path.join(dir, 'task-a1b2c3', 'other.txt')), false, 'made from main, not the current branch');
  assert.equal(gitSync(cwd, 'branch', '--show-current'), 'nullcode/task-a1b2c3');
  assert.equal(gitSync(repo, 'branch', '--show-current'), 'feat/other', 'the main checkout stays on its branch');
  assert.equal(gitSync(repo, 'status', '--porcelain'), '', 'nothing appears in the repository');

  const ref = store.of(cwd)!;
  assert.deepEqual(ref, { project: path.join(repo, 'sub'), repo, root: path.join(dir, 'task-a1b2c3'), branch: 'nullcode/task-a1b2c3' });
  assert.deepEqual(new WorktreeStore(dir).of(path.join(dir, 'task-a1b2c3')), { ...ref, project: repo }, 'the record is read back from disk');
  assert.equal(store.projectOf(cwd), path.join(repo, 'sub'));
  assert.equal(store.projectOf(repo), repo);
  assert.equal(store.of(dir), null);
  assert.equal(store.of(path.join(dir, 'no-record')), null);
  assert.equal(store.of(path.join(dir, '..', 'sessions')), null);

  await assert.rejects(store.add(repo, repo, 'task-a1b2c3', 'main'), 'git refuses an existing branch');
  assert.ok(store.of(cwd), 'a failed add keeps the existing record');

  await writeFile(path.join(cwd, 'wip.txt'), 'unsaved work\n');
  assert.match((await store.remove(ref)) ?? '', /untracked|modified/, 'a worktree with changes stays');
  assert.ok(existsSync(path.join(cwd, 'wip.txt')));
  gitSync(cwd, 'add', '.');
  gitSync(cwd, 'commit', '-q', '-m', 'work');
  assert.match((await store.remove(ref)) ?? '', /not fully merged/, 'a clean worktree goes, its unmerged branch stays');
  assert.equal(existsSync(ref.root), false);
  assert.equal(existsSync(path.join(dir, 'task-a1b2c3.json')), false);
  assert.equal(gitSync(repo, 'branch', '--list', ref.branch).replace(/^[*+ ]+/, ''), ref.branch);

  // A project folder that exists only on the current branch has no counterpart in a worktree from main.
  await mkdir(path.join(repo, 'only-here'));
  await writeFile(path.join(repo, 'only-here', 'x.txt'), 'x\n');
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-q', '-m', 'only here');
  await assert.rejects(store.add(path.join(repo, 'only-here'), repo, 'missing-0a0b0c', 'main'), /only-here does not exist on main/);
  assert.equal(existsSync(path.join(dir, 'missing-0a0b0c')), false, 'the worktree is removed again');
  assert.equal(existsSync(path.join(dir, 'missing-0a0b0c.json')), false);
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/missing-0a0b0c'), '');

  const second = await store.add(repo, repo, 'second-d4e5f6', null);
  assert.equal(await store.remove(store.of(second)!), null, 'a clean worktree without new commits goes with its branch');
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/second-d4e5f6'), '');
});
