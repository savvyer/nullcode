/** What the Changes panel shows. */
import type { Hunk } from './diff.ts';

/**
 * `branch`: the working tree against where the branch left another one, or without one against the
 * last commit. `uncommitted`: against the last commit. `commit`: what one commit changed. `session`:
 * files the agent's `write` and `edit` calls changed, from checkpoints (no git needed).
 */
export const CHANGE_SCOPES = ['branch', 'uncommitted', 'commit', 'session'] as const;
export type ChangeScope = (typeof CHANGE_SCOPES)[number];

export interface FileChange {
  /** Names the file among the others: relative to the repository, or the absolute path in the session scope. */
  id: string;
  /** Relative to the session's folder with `/` separators (`../x` in the repository around it), or absolute when outside both. */
  path: string;
  /** Absolute. */
  file: string;
  /** Of a renamed file, as `path`. */
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed';
  add: number;
  del: number;
  hunks: Hunk[];
  /** Why there are no hunks, when there should be. */
  note: 'binary' | 'too-large' | 'no-snapshot' | 'unreadable' | 'repository' | null;
  /** The checkpoint a revert goes back to; null when the content was not stored or the scope is git's. */
  checkpoint: string | null;
}

export interface Commit {
  sha: string;
  /** First line of its message. */
  subject: string;
  /** Made on this branch: not in the branch compared with. */
  own: boolean;
}

export interface Branch {
  /** Full name: `refs/heads/x` or `refs/remotes/origin/x`. */
  ref: string;
  name: string;
}

/** What the panel can be pointed at. */
export interface ChangeRefs {
  /** Latest commit first, local ones before remote ones. */
  branches: Branch[];
  /** What `branch` compares with when no branch is chosen; null when there is nothing. */
  base: Branch | null;
  /** Of the current branch, latest first: its own, then some of those before it. */
  commits: Commit[];
}

export interface ChangeSet {
  /** The scope this is of: `session` instead of the one asked for when the folder is in no git repository. */
  scope: ChangeScope;
  /** `branch` only: the branch compared with; null when there is none, or no common commit with it. */
  base: Branch | null;
  /** `commit` only; null when it is not there (any more). */
  commit: Commit | null;
  files: FileChange[];
  /** Files left out. */
  omitted: number;
}
