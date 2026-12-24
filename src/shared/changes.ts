/** What the Changes panel shows. */
import type { Hunk } from './diff.ts';

/**
 * `turn` and `session`: files the agent's `write` and `edit` calls changed since the user's last
 * message or in the whole session, from checkpoints (no git needed). The others are the
 * repository's, whoever made the change: `branch` compares the working tree with where the branch
 * left the default one.
 */
export const CHANGE_SCOPES = ['turn', 'session', 'unstaged', 'staged', 'branch'] as const;
export type ChangeScope = (typeof CHANGE_SCOPES)[number];

export const CHANGE_ACTIONS = ['stage', 'unstage', 'discard'] as const;
export type ChangeAction = (typeof CHANGE_ACTIONS)[number];

export interface FileChange {
  /** Names the file in the calls: relative to the repository, or the absolute path for a checkpoint scope. */
  id: string;
  /** Relative to the session's folder with `/` separators (`../x` in the repository around it), or absolute when outside both. */
  path: string;
  /** Absolute. */
  file: string;
  /** Of a renamed file, as `path`. */
  oldPath: string | null;
  status: 'added' | 'modified' | 'deleted' | 'renamed' | 'conflict';
  /** git has no content of it yet: discarding deletes it. */
  untracked: boolean;
  add: number;
  del: number;
  hunks: Hunk[];
  /** Why there are no hunks, when there should be. */
  note: 'binary' | 'too-large' | 'no-snapshot' | 'unreadable' | null;
  /** The checkpoint a revert goes back to; null when the content was not stored or the scope is git's. */
  checkpoint: string | null;
}

export interface ChangeSet {
  /** False: the scope needs a git repository and the folder is in none. */
  available: boolean;
  /** `branch` only: the branch compared with; null when there is none. */
  base: string | null;
  files: FileChange[];
  /** Files left out. */
  omitted: number;
}
