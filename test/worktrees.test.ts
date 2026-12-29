import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { buildPiArgs, worktreePrompt } from '../src/main/pi/launch.ts';
import { gitInfo, renameLegacyRecords, unusedWorktrees, WorktreeStore, type WorktreeRef } from '../src/main/worktrees.ts';
import { AppFailure } from '../src/shared/errors.ts';
import { canWorktree, worktreeName, type GitInfo } from '../src/shared/worktrees.ts';
import { GIT_ENV, gitSync, makeRepo } from './helpers/git.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await realpath(await tempDir('nullcode-worktrees-'));

test('worktree names come from the first prompt plus a random suffix', () => {
  assert.equal(worktreeName('Fix the login form, please!', '3fa9c1'), 'fix-the-login-form-3fa9c1');
  assert.equal(worktreeName('Почини форму входа', '3fa9c1'), '3fa9c1');
  assert.equal(worktreeName('a'.repeat(80), '3fa9c1'), `${'a'.repeat(40)}-3fa9c1`);
});

test('a worktree needs a repository with a commit, on any branch', () => {
  const on = (o: Partial<GitInfo>): GitInfo => ({ root: '/r', hasCommits: true, branch: 'main', defaultBranch: 'main', ...o });
  assert.equal(canWorktree(on({})), true);
  assert.equal(canWorktree(on({ branch: 'feat/x' })), true);
  assert.equal(canWorktree(on({ branch: null })), true);
  assert.equal(canWorktree(on({ hasCommits: false })), false);
  assert.equal(canWorktree(on({ root: null })), false);
});

test('the agent of a worktree session is told where it works', () => {
  const spec = { cwd: '/data/worktrees/x1', model: { provider: 'p', id: 'm', level: 'off' as const }, session: null, sessionDir: '/s', trust: 'none' as const, piPackage: '/app/out/pi-package' };
  assert.equal(buildPiArgs(spec).includes('--append-system-prompt'), false);
  const args = buildPiArgs({ ...spec, worktree: { root: spec.cwd, branch: 'nullcode/x1', project: '/r' } });
  const text = args[args.indexOf('--append-system-prompt') + 1]!;
  assert.equal(text, worktreePrompt({ branch: 'nullcode/x1', project: '/r' }, spec.cwd));
  assert.match(text, /nullcode\/x1/);
  assert.match(text, /main checkout is \/r/);
});

test('git in tests reads no machine config (helpers/git.ts)', async () => {
  const repo = await makeRepo(path.join(tmp, 'isolated'));
  // By content, not by --show-origin: git quotes a config path that has backslashes (Windows).
  const outside = gitSync(repo, 'config', '--show-scope', '--list').split('\n').filter((line) => !line.startsWith('local\t'));
  const fixture = gitSync(repo, 'config', '--file', GIT_ENV.GIT_CONFIG_GLOBAL, '--list').split('\n');
  assert.deepEqual(outside, fixture.map((line) => `global\t${line}`));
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
  assert.deepEqual(ref, { project: path.join(repo, 'sub'), repo, root: path.join(dir, 'task-a1b2c3'), branch: 'nullcode/task-a1b2c3', owner: null });
  assert.deepEqual(new WorktreeStore(dir).of(path.join(dir, 'task-a1b2c3')), { ...ref, project: repo }, 'the record is read back from disk');
  assert.equal(store.of(cwd)?.project, path.join(repo, 'sub'));
  assert.equal(store.of(repo), null);
  assert.equal(store.of(dir), null);
  assert.equal(store.of(path.join(dir, 'no-record')), null);
  assert.equal(store.of(path.join(dir, '..', 'sessions')), null);

  await assert.rejects(store.add(repo, repo, 'task-a1b2c3', 'main'), 'git refuses an existing branch');
  assert.ok(store.of(cwd), 'a failed add keeps the existing record');

  // In any state: an unmerged commit, a modified file and an untracked one all go.
  await writeFile(path.join(cwd, 'a.txt'), 'committed\n');
  gitSync(cwd, 'commit', '-q', '-am', 'work');
  await writeFile(path.join(cwd, 'a.txt'), 'changed\n');
  await writeFile(path.join(cwd, 'wip.txt'), 'unsaved work\n');
  await store.remove(ref);
  assert.equal(existsSync(ref.root), false);
  assert.equal(existsSync(path.join(dir, 'task-a1b2c3.worktree')), false);
  assert.equal(store.of(cwd), null);
  assert.equal(gitSync(repo, 'branch', '--list', ref.branch), '', 'the unmerged branch goes too');
  assert.equal(gitSync(repo, 'worktree', 'list').includes(ref.root), false);
  assert.equal(gitSync(repo, 'branch', '--show-current'), 'feat/other', 'only the recorded branch: the checkout keeps its own');

  // A folder removed by hand: git's record is pruned, the branch and the record go.
  const gone = await store.add(repo, repo, 'gone-1a2b3c', 'main');
  await rm(gone, { recursive: true, force: true });
  await store.remove(store.of(gone)!);
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/gone-1a2b3c'), '');
  assert.equal(gitSync(repo, 'worktree', 'list').includes('gone-1a2b3c'), false);

  // A project folder that exists only on the current branch has no counterpart in a worktree from main.
  await mkdir(path.join(repo, 'only-here'));
  await writeFile(path.join(repo, 'only-here', 'x.txt'), 'x\n');
  gitSync(repo, 'add', '.');
  gitSync(repo, 'commit', '-q', '-m', 'only here');
  await assert.rejects(store.add(path.join(repo, 'only-here'), repo, 'missing-0a0b0c', 'main'), /only-here does not exist on main/);
  assert.equal(existsSync(path.join(dir, 'missing-0a0b0c')), false, 'the worktree is removed again');
  assert.equal(existsSync(path.join(dir, 'missing-0a0b0c.worktree')), false);
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/missing-0a0b0c'), '');

  // `all` reads the records from disk, with their owner.
  const second = await store.add(repo, repo, 'second-d4e5f6', null);
  const nested = await store.add(second, second, 'nested-a0a0a0', null, 'session-1');
  const later = new WorktreeStore(dir);
  assert.deepEqual(later.all().map((r) => [r.branch, r.owner]).sort(), [['nullcode/nested-a0a0a0', 'session-1'], ['nullcode/second-d4e5f6', null]]);

  // A worktree made from another one (a subagent's, from its caller's) is removed after it too: git
  // finds the repository from the worktree itself, not from the checkout it was made from.
  await later.remove(later.of(second)!);
  await later.remove(later.of(nested)!);
  assert.equal(existsSync(nested), false);
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/*'), '', 'both branches go');
  assert.equal(gitSync(repo, 'worktree', 'list').split('\n').length, 1, 'and git forgets both: only the main checkout is left');

  // A folder that is not a worktree (git failed half way) inside another repository: git is not
  // run there; the folder and the record go.
  const outer = await makeRepo(path.join(tmp, 'outer'));
  const inner = new WorktreeStore(path.join(outer, 'data', 'worktrees'));
  const half = await inner.add(repo, repo, 'half-b1b2b3', 'main');
  await rm(path.join(half, '.git'));
  gitSync(outer, 'branch', 'nullcode/half-b1b2b3');
  await inner.remove(inner.of(half)!);
  assert.equal(existsSync(half), false);
  assert.equal(gitSync(outer, 'branch', '--list', 'nullcode/half-b1b2b3').replace(/^[*+ ]+/, ''), 'nullcode/half-b1b2b3', 'the outer repository is not touched');
  assert.equal(gitSync(repo, 'branch', '--list', 'nullcode/half-b1b2b3'), '', 'its own branch goes, through repo');

  // Its repository gone: the folder and the record go all the same.
  const lost = await makeRepo(path.join(tmp, 'lost'));
  const orphan = await later.add(lost, lost, 'orphan-4d5e6f', 'main');
  await rm(lost, { recursive: true, force: true });
  await later.remove(later.of(orphan)!);
  assert.equal(existsSync(orphan), false);
  assert.equal(existsSync(path.join(dir, 'orphan-4d5e6f.worktree')), false);
});

test('the store knows what goes for good with a worktree: uncommitted files, and commits no other branch has', async () => {
  const repo = await makeRepo(path.join(tmp, 'loss'));
  const store = new WorktreeStore(path.join(tmp, 'loss-worktrees'));
  const make = async (name: string, base: string) => {
    const root = await store.add(repo, repo, name, base);
    return { root, ref: store.of(root)! };
  };
  const loss = (...refs: WorktreeRef[]) => store.loss(refs[0]!, refs);
  const nothing = { files: false, commits: false, unknown: false };
  const { root, ref } = await make('one-a1b2c3', 'main');
  assert.deepEqual(await loss(ref), nothing);
  await writeFile(path.join(root, '.git-ignored'), 'x\n');
  await writeFile(path.join(repo, '.git', 'info', 'exclude'), '.git-ignored\n');
  assert.deepEqual(await loss(ref), nothing, 'ignored files are not work');
  await writeFile(path.join(root, 'new.txt'), 'x\n');
  gitSync(repo, 'config', 'status.showUntrackedFiles', 'no');
  assert.deepEqual(await loss(ref), { ...nothing, files: true }, 'whatever git status is set to');
  gitSync(root, 'add', '.');
  gitSync(root, 'commit', '-q', '-m', 'work');
  assert.deepEqual(await loss(ref), { ...nothing, commits: true });

  const second = await make('two-a1b2c3', ref.branch);
  assert.deepEqual(await loss(ref), nothing, 'the other worktree has the commit too');
  assert.deepEqual(await loss(ref, second.ref), { ...nothing, commits: true }, 'unless it goes as well');
  await store.remove(second.ref);
  gitSync(repo, 'update-ref', 'refs/remotes/origin/pushed', ref.branch);
  assert.deepEqual(await loss(ref), nothing, 'pushed');
  gitSync(repo, 'update-ref', '-d', 'refs/remotes/origin/pushed');
  gitSync(repo, 'merge', '-q', '--ff-only', ref.branch);
  assert.deepEqual(await loss(ref), nothing, 'merged');

  // The agent left its branch: one it made stays, commits on none go.
  gitSync(root, 'switch', '-q', '-c', 'feat/own');
  gitSync(root, 'branch', '-q', '-D', ref.branch);
  gitSync(root, 'commit', '-q', '--allow-empty', '-m', 'on its own branch');
  assert.deepEqual(await loss(ref), nothing);
  gitSync(root, 'switch', '-q', '--detach');
  gitSync(root, 'commit', '-q', '--allow-empty', '-m', 'on none');
  assert.deepEqual(await loss(ref), { ...nothing, commits: true });

  await rm(path.join(root, '.git'));
  assert.deepEqual(await loss(ref), { ...nothing, unknown: true }, 'no worktree for git any more');
  await rm(root, { recursive: true });
  assert.deepEqual(await loss(ref), nothing);
  const stopped = new WorktreeStore(path.join(tmp, 'loss-worktrees'), { project: repo, git: () => Promise.reject(new AppFailure('docker-unavailable', 'stopped')) });
  assert.deepEqual(await stopped.loss(ref, [ref]), { ...nothing, unknown: true }, 'the branch goes once the sandbox runs again');
});

test('uncommitted work in a submodule goes with a worktree too, also when git status is set to leave it out', async () => {
  const inner = await makeRepo(path.join(tmp, 'loss-inner'));
  const repo = await makeRepo(path.join(tmp, 'loss-outer'));
  gitSync(repo, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'add', inner, 'inner');
  gitSync(repo, 'commit', '-q', '-m', 'submodule');
  const store = new WorktreeStore(path.join(tmp, 'loss-submodule-worktrees'));
  const root = await store.add(repo, repo, 'one-a1b2c3', 'main');
  const ref = store.of(root)!;
  gitSync(root, '-c', 'protocol.file.allow=always', 'submodule', '--quiet', 'update', '--init');
  gitSync(repo, 'config', 'diff.ignoreSubmodules', 'dirty');
  assert.equal((await store.loss(ref, [ref])).files, false);
  await writeFile(path.join(root, 'inner', 'new.txt'), 'x\n');
  assert.deepEqual(await store.loss(ref, [ref]), { files: true, commits: false, unknown: false });
});

test('a record does not shadow its worktree when Node resolves the folder, as `electron .` does', async () => {
  const repo = await makeRepo(path.join(tmp, 'shadow'));
  const dir = path.join(tmp, 'shadow-worktrees');
  const root = await new WorktreeStore(dir).add(repo, repo, 'app-a1b2c3', 'main');
  await writeFile(path.join(root, 'index.js'), '');
  assert.equal(createRequire(import.meta.url).resolve(root), path.join(root, 'index.js'));
});

test('records of older versions are renamed and still name their project', async () => {
  const repo = await makeRepo(path.join(tmp, 'legacy'));
  const dir = path.join(tmp, 'legacy-worktrees');
  const root = await new WorktreeStore(dir).add(repo, repo, 'old-a1b2c3', 'main', 'session-1');
  await rename(path.join(dir, 'old-a1b2c3.worktree'), path.join(dir, 'old-a1b2c3.json'));
  await renameLegacyRecords(dir);
  assert.deepEqual((await readdir(dir)).sort(), ['old-a1b2c3', 'old-a1b2c3.worktree']);
  assert.deepEqual(new WorktreeStore(dir).all(), [{ project: repo, repo, root, branch: 'nullcode/old-a1b2c3', owner: 'session-1' }]);
});

test('a worktree is unused when no session holds it: by its cwd, or as the owner of a subagent worktree', () => {
  const ref = (root: string, owner: string | null): WorktreeRef => ({ project: '/p', repo: '/p', root, branch: 'nullcode/x', owner });
  const own = ref('/w/a', null);
  const sub = ref('/w/b', 's1');
  const session = (id: string, root: string | null) => ({ id, worktree: root ? { root, branch: 'nullcode/x' } : null });
  assert.deepEqual(unusedWorktrees([own, sub], [session('s1', '/w/a')]), [], 'the session holds both');
  assert.deepEqual(unusedWorktrees([own, sub], [session('s2', '/w/a')]), [sub], 'its owner is gone');
  assert.deepEqual(unusedWorktrees([own, sub], [session('s1', null)]), [own], 'nobody runs in it');
  assert.deepEqual(unusedWorktrees([own, sub], []), [own, sub]);
});
