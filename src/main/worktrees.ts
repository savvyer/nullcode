/**
 * Git worktrees of sessions (rules in src/shared/worktrees.ts). A session that gets one works in
 * `<userData>/worktrees/<name>` on a new branch `nullcode/<name>`, made from the repository's
 * default branch (else the current HEAD). Like sessions and settings, worktrees live in the app's
 * data folder: nothing is added to the user's repository besides git's own worktree record and the
 * branch. `<userData>/worktrees/<name>.json` names the checkout the worktree was made from, so its
 * sessions are listed under that project (the session file only knows the worktree as its cwd).
 *
 * Only local git commands run here (no fetch): no network.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage } from '../shared/errors.ts';
import { isRecord } from '../shared/guards.ts';
import type { SessionSummary } from '../shared/api.ts';
import { WORKTREE_BRANCH_PREFIX, worktreeName, type GitInfo, type SessionWorktree } from '../shared/worktrees.ts';
import { isPathInside, pathKey, samePath, writeFileAtomic } from './fs-util.ts';

/** A worktree name nullcode makes (`worktreeName`). */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A session worktree found in a cwd. */
export interface WorktreeRef extends SessionWorktree {
  /** The project folder: the cwd's counterpart in the checkout the worktree was made from. */
  project: string;
  /** Top level of that checkout. */
  repo: string;
  /** A subagent's worktree: the top-level session it belongs to; null for a session's own worktree. */
  owner: string | null;
}

/** `<name>.json` next to a worktree. */
interface WorktreeRecord { repo: string; branch: string; owner: string | null }

function parseRecord(value: unknown): WorktreeRecord | null {
  if (!isRecord(value) || typeof value['repo'] !== 'string' || !path.isAbsolute(value['repo']) || typeof value['branch'] !== 'string') return null;
  return { repo: value['repo'], branch: value['branch'], owner: typeof value['owner'] === 'string' ? value['owner'] : null };
}

/** A fresh worktree name from a label (`worktreeName` with a random suffix). */
export function newWorktreeName(label: string): string {
  return worktreeName(label, randomBytes(3).toString('hex'));
}

/**
 * Worktrees no session holds. A session holds the worktree its cwd lies in, and the subagent
 * worktrees it owns.
 * @param refs Candidates.
 * @param sessions The sessions that remain.
 */
export function unusedWorktrees(refs: readonly WorktreeRef[], sessions: ReadonlyArray<Pick<SessionSummary, 'id' | 'worktree'>>): WorktreeRef[] {
  const ids = new Set(sessions.map((s) => s.id));
  const roots = new Set(sessions.flatMap((s) => (s.worktree ? [pathKey(s.worktree.root)] : [])));
  return refs.filter((ref) => !roots.has(pathKey(ref.root)) && (ref.owner === null || !ids.has(ref.owner)));
}

/** The worktrees folder of the app's data. */
export class WorktreeStore {
  readonly #dir: string;
  /** Records by name; null for a name without a readable record. Read once, then kept by `add` and `remove`. */
  readonly #records = new Map<string, WorktreeRecord | null>();

  /** @param dir `<userData>/worktrees` (realpath form, as pi reports cwds). */
  constructor(dir: string) {
    this.#dir = dir;
  }

  /** `<userData>/worktrees`. */
  get dir(): string {
    return this.#dir;
  }

  /**
   * The worktree a cwd lies in. A project in a repository's subfolder keeps that subfolder inside
   * the worktree: `<worktrees>/<name>/sub` belongs to `<repo>/sub`.
   * @param cwd Absolute session cwd.
   * @returns The worktree, or null outside the worktrees folder or without a record.
   */
  of(cwd: string): WorktreeRef | null {
    if (!isPathInside(this.#dir, cwd) || samePath(cwd, this.#dir)) return null;
    const [name, ...rest] = path.relative(this.#dir, cwd).split(/[\\/]/);
    if (!name || !NAME.test(name)) return null;
    let record = this.#records.get(name);
    if (record === undefined) {
      try {
        record = parseRecord(JSON.parse(readFileSync(this.#record(name), 'utf8')));
      } catch {
        record = null;
      }
      this.#records.set(name, record);
    }
    if (!record) return null;
    return { project: path.join(record.repo, ...rest), repo: record.repo, root: path.join(this.#dir, name), branch: record.branch, owner: record.owner };
  }

  /** The folder a cwd's sessions are listed under: its project for a worktree, else the cwd. */
  projectOf(cwd: string): string {
    return this.of(cwd)?.project ?? cwd;
  }

  /**
   * Creates a session worktree for a project folder.
   * @param cwd The project folder (realpath), the checkout's top level or a folder inside it.
   * @param repo The checkout's top level (`GitInfo.root`).
   * @param name From `worktreeName`.
   * @param base Branch to start from (the default branch), else the checkout's current HEAD.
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
      await git(repo, ['worktree', 'add', '-b', branch, root, base ?? 'HEAD']);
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

  /** Every worktree with a record. Synchronous, so a caller can choose from them before anything else runs. */
  all(): WorktreeRef[] {
    let files: string[];
    try {
      files = readdirSync(this.#dir);
    } catch {
      return [];
    }
    return files.flatMap((file) => {
      const ref = file.endsWith('.json') ? this.of(path.join(this.#dir, file.slice(0, -'.json'.length))) : null;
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
   * removals does not matter. Only a folder removed by hand falls back to `repo`.
   * @param ref The worktree.
   */
  async remove(ref: WorktreeRef): Promise<void> {
    const common = existsSync(ref.root) ? await this.#commonDir(ref.root) : null;
    const run = (args: string[]) => (common ? git(this.#dir, [`--git-dir=${common}`, ...args]) : git(ref.repo, args));
    const failed: string[] = [];
    const note = (error: unknown) => { failed.push(errorMessage(error)); };
    // Twice: also a worktree someone locked.
    if (common) await run(['worktree', 'remove', '--force', '--force', ref.root]).catch(note);
    await rm(ref.root, { recursive: true, force: true });
    if (!common || failed.length > 0) await run(['worktree', 'prune']).catch(() => {});
    await run(['branch', '-D', ref.branch]).catch(note);
    const name = path.basename(ref.root);
    await rm(this.#record(name), { force: true });
    this.#records.delete(name);
    if (failed.length > 0) console.error(`nullcode: removing worktree ${ref.root}: ${failed.join('; ')}`);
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
    return path.join(this.#dir, `${name}.json`);
  }
}

/** Runs git; rejects with git's stderr. */
function git(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (error, stdout, stderr) => {
      if (error) reject(new Error(String(stderr).trim() || error.message));
      else resolve(String(stdout).trim());
    });
  });
}

const gitOrNull = (cwd: string, args: string[]) => git(cwd, args).catch(() => null);

/**
 * The repository of a folder: its top level, current and default branch. One round of git calls
 * (a second only when `origin/HEAD` names a branch other than main or master).
 * @param dir Absolute folder.
 * @returns `root: null` outside a repository or without git.
 */
export async function gitInfo(dir: string): Promise<GitInfo> {
  const [root, head, branch, remoteHead, local] = await Promise.all([
    gitOrNull(dir, ['rev-parse', '--show-toplevel']),
    gitOrNull(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitOrNull(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    gitOrNull(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
    // Full names: `:short` turns into `heads/main` when a tag is called main too.
    gitOrNull(dir, ['for-each-ref', '--format=%(refname)', 'refs/heads/main', 'refs/heads/master']),
  ]);
  if (root === null) return { root: null, hasCommits: false, branch: null, defaultBranch: null };
  const existing = new Set(local?.split('\n').filter(Boolean).map((ref) => ref.replace(/^refs\/heads\//, '')));
  const remote = remoteHead?.startsWith('origin/') ? remoteHead.slice('origin/'.length) : null;
  if (remote && !existing.has(remote) && (await gitOrNull(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${remote}`])) !== null) existing.add(remote);
  const defaultBranch = [remote, 'main', 'master'].find((name) => name && existing.has(name)) ?? null;
  return { root: path.resolve(root), hasCommits: head !== null, branch: branch || null, defaultBranch };
}
