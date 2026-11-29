/** Session worktrees: names, the decision rule, the agent's prompt, and the store with real git (add, map, remove). */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { buildPiArgs, worktreePrompt } from '../src/main/pi/launch.ts';
import { placeOf } from '../src/main/sessions/service.ts';
import { gitInfo, worktreeName, worktreeReason, WorktreeStore } from '../src/main/worktrees.ts';
import type { GitInfo } from '../src/shared/api.ts';
import { gitSync, makeRepo } from './helpers/git.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await realpath(await tempDir('nullcode-worktrees-'));

test('worktree names come from the first prompt plus a random suffix', () => {
  assert.equal(worktreeName('Fix the login form, please!', '3fa9c1'), 'fix-the-login-form-3fa9c1');
  assert.equal(worktreeName('Почини форму входа', '3fa9c1'), '3fa9c1');
  assert.equal(worktreeName('a'.repeat(80), '3fa9c1'), `${'a'.repeat(40)}-3fa9c1`);
});

test('a session gets a worktree when asked, or when the checkout is on another branch', () => {
  const on = (o: Partial<GitInfo>): GitInfo => ({ repo: true, hasCommits: true, branch: 'main', defaultBranch: 'main', otherBranch: false, ...o });
  assert.equal(worktreeReason(true, on({})), 'requested');
  assert.equal(worktreeReason(false, on({})), null);
  assert.equal(worktreeReason(false, on({ branch: 'feat/x', otherBranch: true })), 'other-branch');
  assert.equal(worktreeReason(true, on({ hasCommits: false })), null);
  assert.equal(worktreeReason(true, on({ repo: false })), null);
});

test('the agent of a worktree session is told where it works', () => {
  const spec = { kind: 'project' as const, cwd: '/r/.nullcode/worktrees/x1', model: { provider: 'p', id: 'm', level: 'off' as const }, session: null, sessionDir: '/s', trust: 'none' as const, codemode: false, extensions: [] };
  assert.equal(buildPiArgs(spec).includes('--append-system-prompt'), false);
  const args = buildPiArgs({ ...spec, worktree: { branch: 'nullcode/x1', project: '/r' } });
  const text = args[args.indexOf('--append-system-prompt') + 1]!;
  assert.equal(text, worktreePrompt({ branch: 'nullcode/x1', project: '/r' }, spec.cwd));
  assert.match(text, /nullcode\/x1/);
  assert.match(text, /main checkout is \/r/);
});

test('gitInfo reads the current and default branch', async () => {
  const plain = path.join(tmp, 'plain');
  await mkdir(plain);
  assert.equal((await gitInfo(plain)).repo, false);
  const empty = path.join(tmp, 'empty');
  await mkdir(empty);
  gitSync(empty, 'init', '-q', '-b', 'main');
  assert.deepEqual(await gitInfo(empty), { repo: true, hasCommits: false, branch: 'main', defaultBranch: null, otherBranch: false });
  const repo = await makeRepo(path.join(tmp, 'info'));
  assert.deepEqual(await gitInfo(path.join(repo, 'sub')), { repo: true, hasCommits: true, branch: 'main', defaultBranch: 'main', otherBranch: false });
  gitSync(repo, 'switch', '-q', '-c', 'feat/other');
  assert.deepEqual(await gitInfo(repo), { repo: true, hasCommits: true, branch: 'feat/other', defaultBranch: 'main', otherBranch: true });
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

  const cwd = await store.add(path.join(repo, 'sub'), 'task-a1b2c3', 'main');
  assert.equal(cwd, path.join(dir, 'task-a1b2c3', 'sub'));
  assert.equal(await readFile(path.join(cwd, 'a.txt'), 'utf8'), 'a\n');
  assert.equal(existsSync(path.join(dir, 'task-a1b2c3', 'other.txt')), false, 'made from main, not the current branch');
  assert.equal(gitSync(cwd, 'branch', '--show-current'), 'nullcode/task-a1b2c3');
  assert.equal(gitSync(repo, 'branch', '--show-current'), 'feat/other', 'the main checkout stays on its branch');
  assert.equal(gitSync(repo, 'status', '--porcelain'), '', 'nothing appears in the repository');

  const ref = store.of(cwd)!;
  assert.deepEqual(ref, { project: path.join(repo, 'sub'), repo, root: path.join(dir, 'task-a1b2c3'), name: 'task-a1b2c3', branch: 'nullcode/task-a1b2c3' });
  assert.deepEqual(new WorktreeStore(dir).of(path.join(dir, 'task-a1b2c3')), { ...ref, project: repo }, 'the record is read back from disk');
  assert.deepEqual(placeOf(store, 'project', cwd), { cwd: path.join(repo, 'sub'), worktree: { path: cwd, branch: 'nullcode/task-a1b2c3' } });
  assert.deepEqual(placeOf(store, 'project', repo), { cwd: repo, worktree: null });
  assert.equal(store.of(dir), null);
  assert.equal(store.of(path.join(dir, 'no-record')), null);
  assert.equal(store.of(path.join(dir, '..', 'sessions')), null);

  await assert.rejects(store.add(repo, 'task-a1b2c3', 'main'), 'git refuses an existing branch');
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

  const second = await store.add(repo, 'second-d4e5f6', null);
  assert.equal(await store.remove(store.of(second)!), null, 'a clean worktree without new commits goes with its branch');
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/second-d4e5f6'), '');
});
