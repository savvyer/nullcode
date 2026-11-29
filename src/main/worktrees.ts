/**
 * Git worktrees of sessions. A session that gets one works in `<userData>/worktrees/<name>` on a
 * new branch `nullcode/<name>`, made from the repository's default branch (else the current HEAD).
 * Like sessions and settings, worktrees live in the app's data folder: nothing is added to the
 * user's repository besides git's own worktree record and the branch. `<userData>/worktrees/<name>.json`
 * names the repository the worktree belongs to, so the sidebar lists its sessions under that project
 * (the session file only knows the worktree as its cwd).
 *
 * Only local git commands run here (no fetch): no network.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { WORKTREE_BRANCH_PREFIX, type GitInfo } from '../shared/api.ts';
import { isPathInside, pathKey, writeFileAtomic } from './fs-util.ts';

/** A worktree name nullcode makes (`worktreeName`). */
const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A session worktree found in a cwd. */
export interface WorktreeRef {
  /** The project folder the worktree belongs to: the cwd's counterpart in the repository it was made from. */
  project: string;
  /** Root of the repository checkout it was made from. */
  repo: string;
  /** Root of the worktree (`<userData>/worktrees/<name>`). */
  root: string;
  name: string;
  /** The branch nullcode created for it (the agent may have switched since). */
  branch: string;
}

/** `<name>.json` next to a worktree. */
interface WorktreeRecord { repo: string; branch: string }

function parseRecord(text: string): WorktreeRecord | null {
  const v = JSON.parse(text) as Partial<WorktreeRecord>;
  return typeof v.repo === 'string' && path.isAbsolute(v.repo) && typeof v.branch === 'string' ? { repo: v.repo, branch: v.branch } : null;
}

/** The worktrees folder of the app's data. */
export class WorktreeStore {
  readonly dir: string;
  /** Records by name; null for a name without a readable record. */
  readonly #records = new Map<string, WorktreeRecord | null>();

  /** @param dir `<userData>/worktrees` (realpath form, as pi reports cwds). */
  constructor(dir: string) {
    this.dir = dir;
  }

  /**
   * The worktree a cwd lies in. A project in a repository's subfolder keeps that subfolder inside
   * the worktree: `<worktrees>/<name>/sub` belongs to `<repo>/sub`.
   * @param cwd Absolute session cwd.
   * @returns The worktree, or null outside the worktrees folder or without a record.
   */
  of(cwd: string): WorktreeRef | null {
    if (!isPathInside(this.dir, cwd) || pathKey(cwd) === pathKey(this.dir)) return null;
    const [name, ...rest] = path.relative(this.dir, cwd).split(/[\\/]/);
    if (!name || !NAME.test(name)) return null;
    let record = this.#records.get(name);
    if (record === undefined) {
      try {
        record = parseRecord(readFileSync(path.join(this.dir, `${name}.json`), 'utf8'));
      } catch {
        record = null;
      }
      this.#records.set(name, record);
    }
    if (!record) return null;
    return { project: path.join(record.repo, ...rest), repo: record.repo, root: path.join(this.dir, name), name, branch: record.branch };
  }

  /**
   * Creates a session worktree for a project folder.
   * @param cwd The project folder (realpath), the repository root or a folder inside it.
   * @param name From `worktreeName`.
   * @param base Branch to start from (the default branch), else the current HEAD.
   * @returns The new cwd: the project folder's counterpart inside the worktree.
   */
  async add(cwd: string, name: string, base: string | null): Promise<string> {
    if (!NAME.test(name)) throw new Error(`invalid worktree name ${name}`);
    const repo = path.resolve(await git(cwd, ['rev-parse', '--show-toplevel']));
    const root = path.join(this.dir, name);
    const branch = WORKTREE_BRANCH_PREFIX + name;
    if (existsSync(root) || existsSync(path.join(this.dir, `${name}.json`))) throw new Error(`worktree ${name} already exists`);
    await mkdir(this.dir, { recursive: true });
    // The record first: a session must never run in a worktree the sidebar cannot place.
    const record: WorktreeRecord = { repo, branch };
    await writeFileAtomic(path.join(this.dir, `${name}.json`), JSON.stringify(record));
    this.#records.set(name, record);
    try {
      await git(repo, ['worktree', 'add', '-b', branch, root, base ?? 'HEAD']);
    } catch (error) {
      await rm(path.join(this.dir, `${name}.json`), { force: true });
      this.#records.delete(name);
      throw error;
    }
    return path.join(root, path.relative(repo, cwd));
  }

  /**
   * Removes a session worktree whose sessions are all deleted, without losing work: git refuses to
   * remove a worktree with changes or untracked files, and its branch is deleted only when merged
   * (`branch -d`). What git refuses stays, and the reason is returned.
   * @param ref The worktree.
   * @returns null when both went, else git's message.
   */
  async remove(ref: WorktreeRef): Promise<string | null> {
    try {
      await git(ref.repo, ['worktree', 'remove', ref.root]);
    } catch (error) {
      return errorText(error);
    }
    await rm(path.join(this.dir, `${ref.name}.json`), { force: true });
    this.#records.delete(ref.name);
    return git(ref.repo, ['branch', '-d', ref.branch]).then(() => null, errorText);
  }
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * A worktree name from the first prompt: up to four ASCII words and a random suffix, so two
 * sessions with the same prompt never collide ("fix-login-form-3fa9c1"); only the suffix when
 * the prompt has no ASCII words.
 * @param text The first prompt.
 * @param suffix Random lowercase hex.
 */
export function worktreeName(text: string, suffix: string): string {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const slug = words.slice(0, 4).join('-').slice(0, 40).replace(/-+$/, '');
  return slug ? `${slug}-${suffix}` : suffix;
}

/**
 * Whether a session starts in a worktree: when the user asked for it, or when the main checkout is
 * on a branch other than the default one, which suggests another agent is working on that branch.
 * @param requested The composer's Worktree checkbox.
 * @param git The project's repository.
 * @returns Why, or null for working in place (also outside a repository or before its first commit).
 */
export function worktreeReason(requested: boolean, git: GitInfo): 'requested' | 'other-branch' | null {
  if (!git.repo || !git.hasCommits) return null;
  if (requested) return 'requested';
  return git.otherBranch ? 'other-branch' : null;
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
 * The repository of a folder: its current and default branch.
 * @param dir Absolute folder.
 * @returns `repo: false` outside a repository or without git.
 */
export async function gitInfo(dir: string): Promise<GitInfo> {
  const root = await gitOrNull(dir, ['rev-parse', '--show-toplevel']);
  if (root === null) return { repo: false, hasCommits: false, branch: null, defaultBranch: null, otherBranch: false };
  const [head, branch, remoteHead] = await Promise.all([
    gitOrNull(dir, ['rev-parse', '--verify', '--quiet', 'HEAD']),
    gitOrNull(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    gitOrNull(dir, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']),
  ]);
  const candidates = [...(remoteHead?.startsWith('origin/') ? [remoteHead.slice('origin/'.length)] : []), 'main', 'master'];
  let defaultBranch: string | null = null;
  for (const name of candidates) {
    if ((await gitOrNull(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])) !== null) {
      defaultBranch = name;
      break;
    }
  }
  // A detached HEAD counts as another branch too (a rebase or bisect in progress).
  const otherBranch = defaultBranch !== null && branch !== defaultBranch;
  return { repo: true, hasCommits: head !== null, branch: branch || null, defaultBranch, otherBranch };
}
