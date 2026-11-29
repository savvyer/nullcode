/**
 * Session worktree rules shared by the main process (src/main/worktrees.ts), the renderer and the
 * mock: what git reports about a project folder, when a session gets a worktree, and its name.
 */

/** Branch prefix of session worktrees. */
export const WORKTREE_BRANCH_PREFIX = 'nullcode/';

/** The git repository of a project folder (`projects.git`). */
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

/** The session's own git worktree. */
export interface SessionWorktree {
  /** Root of the worktree (`<userData>/worktrees/<name>`). */
  root: string;
  /** The branch created for it. */
  branch: string;
}

/** A worktree can be made: a repository with a commit. */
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

/**
 * Whether a new session starts in a worktree: asked for with the composer's checkbox, or the
 * checkout is on another branch. Never outside a repository or before its first commit.
 */
export function wantsWorktree(requested: boolean, git: GitInfo): boolean {
  return canWorktree(git) && (requested || onOtherBranch(git));
}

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
