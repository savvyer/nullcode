/**
 * Session worktrees live in `<userData>/worktrees/<name>`: nothing is added to the user's repository
 * besides git's own worktree record and the branch. `<name>.worktree` names the checkout the worktree
 * was made from, so its sessions are listed under that project (the session file only knows the
 * worktree as its cwd).
 *
 * Only local git commands run here (no fetch): no network.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { isRecord } from '../shared/guards.ts';
import type { SessionSummary, WorktreeLoss } from '../shared/api.ts';
import { WORKTREE_BRANCH_PREFIX, worktreeName, type GitInfo, type SessionWorktree } from '../shared/worktrees.ts';
import { hostPath } from './sandbox/guest-path.ts';
import { isPathInside, pathKey, samePath, writeFileAtomic } from './fs-util.ts';

/** A worktree name nullcode makes (`worktreeName`). */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface WorktreeRef extends SessionWorktree {
  /** The project folder: the cwd's counterpart in the checkout the worktree was made from. */
  project: string;
  /** Top level of that checkout. */
  repo: string;
  /** A subagent's worktree: the top-level session it belongs to; null for a session's own worktree. */
  owner: string | null;
}

/**
 * A record lies next to its worktree. Not `.json`, `.js` or `.node`: Node resolves the path of a
 * folder to such a file beside it first, so `electron .` in the worktree would load the record.
 */
const RECORD_EXT = '.worktree';

/** Renames the records of nullcode 0.7 and older. One that cannot be renamed is tried again at the next start. */
export async function renameLegacyRecords(dir: string): Promise<void> {
  for (const file of await readdir(dir).catch((): string[] => [])) {
    if (!file.endsWith('.json')) continue;
    const record = path.join(dir, path.basename(file, '.json') + RECORD_EXT);
    await rename(path.join(dir, file), record).catch((error: unknown) => console.error(`nullcode: renaming worktree record ${file}: ${errorMessage(error)}`));
  }
}

interface WorktreeRecord { repo: string; branch: string; owner: string | null }

function parseRecord(value: unknown): WorktreeRecord | null {
  if (!isRecord(value) || typeof value['repo'] !== 'string' || typeof value['branch'] !== 'string') return null;
  const repo = hostPath(value['repo']);
  if (!path.isAbsolute(repo)) return null;
  return { repo, branch: value['branch'], owner: typeof value['owner'] === 'string' ? value['owner'] : null };
}

export function newWorktreeName(label: string): string {
  return worktreeName(label, randomBytes(3).toString('hex'));
}

/** A session holds the worktree its cwd lies in, and the subagent worktrees it owns. */
export function unusedWorktrees(refs: readonly WorktreeRef[], sessions: ReadonlyArray<Pick<SessionSummary, 'id' | 'worktree'>>): WorktreeRef[] {
  const ids = new Set(sessions.map((s) => s.id));
  const roots = new Set(sessions.flatMap((s) => (s.worktree ? [pathKey(s.worktree.root)] : [])));
  return refs.filter((ref) => !roots.has(pathKey(ref.root)) && (ref.owner === null || !ids.has(ref.owner)));
}

/** Runs git; rejects with an `AppFailure` when it cannot run at all, else with git's message. */
export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

/** A store whose folder a sandbox's container writes to, so its records and worktrees are not to be trusted. */
export interface SandboxedWorktrees {
  project: string;
  /** git in the container: hooks and filters of a repository the agent can write to must not run on the host. */
  git: GitRunner;
}

export class WorktreeStore {
  readonly #dir: string;
  readonly #sandbox: SandboxedWorktrees | null;
  /** Records by name; null for a name without a readable record. Read once, then kept by `add` and `remove`. */
  readonly #records = new Map<string, WorktreeRecord | null>();

  /**
   * @param dir `<userData>/worktrees` (realpath form, as pi reports cwds), or a sandbox's.
   */
  constructor(dir: string, sandbox: SandboxedWorktrees | null = null) {
    this.#dir = dir;
    this.#sandbox = sandbox;
  }

  get dir(): string {
    return this.#dir;
  }

  /**
   * A project in a repository's subfolder keeps that subfolder inside the worktree:
   * `<worktrees>/<name>/sub` belongs to `<repo>/sub`.
   */
  of(cwd: string): WorktreeRef | null {
    if (!isPathInside(this.#dir, cwd) || samePath(cwd, this.#dir)) return null;
    const [name, ...rest] = path.relative(this.#dir, cwd).split(/[\\/]/);
    if (!name || !NAME.test(name)) return null;
    let record = this.#records.get(name);
    if (record === undefined) {
      try {
        record = this.#trusted(name, parseRecord(JSON.parse(readFileSync(this.#record(name), 'utf8'))));
      } catch {
        record = null;
      }
      this.#records.set(name, record);
    }
    if (!record) return null;
    return { project: path.join(record.repo, ...rest), repo: record.repo, root: path.join(this.#dir, name), branch: record.branch, owner: record.owner };
  }

  /** A sandbox's record may name only the worktree's own branch, in the project's repository or a worktree next to it. */
  #trusted(name: string, record: WorktreeRecord | null): WorktreeRecord | null {
    if (!this.#sandbox || !record) return record;
    const known = isPathInside(record.repo, this.#sandbox.project) || isPathInside(this.#dir, record.repo);
    return known && record.branch === WORKTREE_BRANCH_PREFIX + name ? record : null;
  }

  /**
   * @param cwd The project folder (realpath), the checkout's top level or a folder inside it.
   * @param repo The checkout's top level (`GitInfo.root`).
   * @param owner For a subagent's worktree: the top-level session it belongs to.
   * @returns The new cwd: the project folder's counterpart inside the worktree.
   */
  async add(cwd: string, repo: string, name: string, base: string | null, owner?: string): Promise<string> {
    if (!NAME.test(name)) throw new Error(`invalid worktree name ${name}`);
    const root = path.join(this.#dir, name);
    if (existsSync(root) || existsSync(this.#record(name))) throw new Error(`worktree ${name} already exists`);
    const branch = WORKTREE_BRANCH_PREFIX + name;
    await mkdir(this.#dir, { recursive: true });
    // The record first: a session must never run in a worktree its project cannot be found for.
    const record: WorktreeRecord = { repo, branch, owner: owner ?? null };
    await writeFileAtomic(this.#record(name), JSON.stringify(record));
    this.#records.set(name, record);
    try {
      await (this.#sandbox?.git ?? git)(repo, ['worktree', 'add', '-b', branch, root, base ?? 'HEAD']);
    } catch (error) {
      await rm(this.#record(name), { force: true });
      this.#records.delete(name);
      throw error;
    }
    const next = path.join(root, path.relative(repo, cwd));
    // A project subfolder that exists only on the current branch has no counterpart in a worktree made from the default one.
    if (!existsSync(next)) {
      await this.remove({ project: cwd, repo, root, branch, owner: owner ?? null });
      throw new Error(`${path.relative(repo, cwd)} does not exist on ${base ?? 'HEAD'}`);
    }
    return next;
  }

  /** Synchronous, so a caller can choose from them before anything else runs. */
  all(): WorktreeRef[] {
    let files: string[];
    try {
      files = readdirSync(this.#dir);
    } catch {
      return [];
    }
    return files.flatMap((file) => {
      const ref = file.endsWith(RECORD_EXT) ? this.of(path.join(this.#dir, file.slice(0, -RECORD_EXT.length))) : null;
      return ref ? [ref] : [];
    });
  }

  /**
   * Removes a worktree whose sessions are all deleted, in any state: its folder with uncommitted
   * work, its `nullcode/` branch even unmerged, and its record. Work that should stay was merged or
   * pushed from the session; deleting the session gives up the rest. Only the recorded branch goes,
   * never another one checked out there. What git refuses is logged; the folder goes regardless.
   *
   * git runs on the repository found from the worktree itself, not in `repo`: that checkout may be
   * another worktree (a subagent's, made from its caller's) that is already gone, so the order of
   * removals does not matter. Only a folder removed by hand falls back to `repo`. In a sandbox it
   * runs in the project. While its container cannot run, the record stays: the next start of the
   * app tries again (`sweepWorktrees`).
   */
  async remove(ref: WorktreeRef): Promise<void> {
    const { run, registered } = await this.#repository(ref);
    const failed: string[] = [];
    let unavailable = false;
    const note = (error: unknown) => {
      failed.push(errorMessage(error));
      unavailable ||= error instanceof AppFailure;
    };
    // Twice: also a worktree someone locked.
    if (registered) await run(['worktree', 'remove', '--force', '--force', ref.root]).catch(note);
    await rm(ref.root, { recursive: true, force: true });
    if (!unavailable) {
      if (!registered || failed.length > 0) await run(['worktree', 'prune']).catch(() => {});
      await run(['branch', '-D', ref.branch]).catch(note);
    }
    if (!unavailable) {
      const name = path.basename(ref.root);
      await rm(this.#record(name), { force: true });
      this.#records.delete(name);
    }
    if (failed.length > 0) console.error(`nullcode: removing worktree ${ref.root}: ${failed.join('; ')}`);
  }

  /**
   * What `remove` would destroy: uncommitted files, and commits that no branch or tag which stays has.
   * @param going The worktrees removed together, whose branches go too.
   */
  async loss(ref: WorktreeRef, going: readonly WorktreeRef[]): Promise<WorktreeLoss> {
    const there = existsSync(ref.root);
    try {
      const { run, registered } = await this.#repository(ref);
      const inside = (args: string[]) => (this.#sandbox ? this.#sandbox.git(ref.root, args) : git(ref.root, args, READ_ENV));
      const [status, commits] = await Promise.all([
        // In full, whatever the user or the repository has `git status` leave out.
        registered ? inside([...READ_FLAGS, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']) : '',
        // The agent may have deleted its branch, or left it for no branch at all.
        (registered ? inside : run)(['rev-list', '--ignore-missing', '--max-count=1', ...(registered ? ['HEAD'] : []), `refs/heads/${ref.branch}`,
          '--not', ...going.map((g) => `--exclude=${g.branch}`), '--branches', '--tags', '--remotes', '--']),
      ]);
      return { files: status.trim() !== '', commits: commits.trim() !== '', unknown: there && !registered };
    } catch (error) {
      // A sandbox that cannot run now: `remove` takes the branch at a later start, also of a folder that is gone.
      return { files: false, commits: false, unknown: there || error instanceof AppFailure };
    }
  }

  /** git for a worktree's repository, and whether its folder is still one of the repository's worktrees. */
  async #repository(ref: WorktreeRef): Promise<{ run: (args: string[]) => Promise<string>; registered: boolean }> {
    const sandbox = this.#sandbox;
    const there = existsSync(ref.root);
    if (sandbox) return { run: (args) => sandbox.git(sandbox.project, args), registered: there };
    const common = there ? await this.#commonDir(ref.root) : null;
    return { run: (args) => (common ? git(this.#dir, [`--git-dir=${common}`, ...args]) : git(ref.repo, args)), registered: common !== null };
  }

  /**
   * The repository's git dir, found from a worktree, or null when the folder is not one: git would
   * otherwise find a repository the folder merely lies in (the data folder inside a home repository).
   */
  async #commonDir(root: string): Promise<string | null> {
    const out = await git(root, ['rev-parse', '--git-common-dir', '--show-toplevel']).catch(() => null);
    const [common, top] = out?.split('\n') ?? [];
    return common && top && samePath(top, root) ? path.resolve(root, common) : null;
  }

  #record(name: string): string {
    return path.join(this.#dir, name + RECORD_EXT);
  }
}

/** git's output as it is, up to 32 MB. */
export function gitRaw(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile('git', args, { cwd, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr).trim() || error.message));
      else resolve(String(stdout));
    });
    // An open stdin would keep a command that reads it waiting.
    child.stdin?.on('error', () => {});
    child.stdin?.end();
  });
}

export const git = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<string> => gitRaw(cwd, args, env).then((out) => out.trim());

/** For reading: a missing object is not fetched, which would run programs the repository's config names. */
export const READ_ENV = { GIT_NO_LAZY_FETCH: '1' };
/** Also for reading. `fsmonitor` names a program a repository's config could start at every read. */
export const READ_FLAGS = ['--no-optional-locks', '-c', 'core.fsmonitor=false'];
export const gitOrNull = (cwd: string, args: string[]) => git(cwd, args, READ_ENV).catch(() => null);

/** @param read git in the repository; null for a command that failed. */
export async function gitBranches(read: (args: string[]) => Promise<string | null>): Promise<Pick<GitInfo, 'branch' | 'defaultBranch'>> {
  const [branch, remoteHead, local] = await Promise.all([
    read(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    read(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
    // Full names: `:short` turns into `heads/main` when a tag is called main too.
    read(['for-each-ref', '--format=%(refname)', 'refs/heads/main', 'refs/heads/master']),
  ]);
  const existing = new Set(local?.split('\n').filter(Boolean).map((ref) => ref.replace(/^refs\/heads\//, '')));
  const remote = remoteHead?.startsWith('origin/') ? remoteHead.slice('origin/'.length) : null;
  if (remote && !existing.has(remote) && (await read(['show-ref', '--verify', '--quiet', `refs/heads/${remote}`])) !== null) existing.add(remote);
  return { branch: branch || null, defaultBranch: [remote, 'main', 'master'].find((name) => name && existing.has(name)) ?? null };
}

export async function gitInfo(dir: string): Promise<GitInfo> {
  const read = (args: string[]) => gitOrNull(dir, args);
  const [root, head, branches] = await Promise.all([
    read(['rev-parse', '--show-toplevel']),
    read(['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitBranches(read),
  ]);
  if (root === null) return { root: null, hasCommits: false, branch: null, defaultBranch: null };
  return { root: path.resolve(root), hasCommits: head !== null, ...branches };
}
