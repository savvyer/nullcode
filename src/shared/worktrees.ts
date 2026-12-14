import type { SessionSummary } from './api.ts';

export const WORKTREE_BRANCH_PREFIX = 'nullcode/';

export interface GitInfo {
  /** Top level of the checkout the folder is in; null outside a repository (or without git). */
  root: string | null;
  /** HEAD points at a commit; a worktree needs one. */
  hasCommits: boolean;
  /** Current branch of the checkout; null when detached. */
  branch: string | null;
  /** `origin/HEAD`'s branch, else `main` or `master`, when such a local branch exists. */
  defaultBranch: string | null;
}

export interface SessionWorktree {
  /** Root of the worktree (`<userData>/worktrees/<name>`). */
  root: string;
  branch: string;
}

/**
 * The folder a session's tools work in: a worktree session's worktree (maybe on another branch), the
 * own folder of a session without a project folder (a draft does not have one yet), else the project.
 */
export function sessionFolder(own: Pick<SessionSummary, 'cwd' | 'worktree' | 'kind'> | undefined, project: string | null): string | null {
  return own?.worktree || own?.kind === 'nofolder' ? own.cwd : project;
}

export function canWorktree(git: GitInfo): boolean {
  return git.root !== null && git.hasCommits;
}

/**
 * The checkout is not on its default branch (a detached HEAD counts): another agent may be
 * working there, so new sessions get a worktree even without the checkbox.
 */
export function onOtherBranch(git: GitInfo): boolean {
  return git.defaultBranch !== null && git.branch !== git.defaultBranch;
}

export function wantsWorktree(requested: boolean, git: GitInfo): boolean {
  return canWorktree(git) && (requested || onOtherBranch(git));
}

/**
 * A worktree name from the first prompt: up to four ASCII words and a random suffix, so two
 * sessions with the same prompt never collide ("fix-login-form-3fa9c1"); only the suffix when
 * the prompt has no ASCII words.
 * @param suffix Random lowercase hex.
 */
export function worktreeName(text: string, suffix: string): string {
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const slug = words.slice(0, 4).join('-').slice(0, 40).replace(/-+$/, '');
  return slug ? `${slug}-${suffix}` : suffix;
}
