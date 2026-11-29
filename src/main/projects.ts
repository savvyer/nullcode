/**
 * Known project folders: the folders project sessions on disk are listed under (for a worktree
 * session, the folder it was made from) plus the folders the user picked in the folder dialog
 * during this run (kept in memory: a picked folder only matters until its first session exists).
 * The renderer may name only these as projects (IPC confinement).
 */
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectInfo } from '../shared/api.ts';
import { AppFailure } from '../shared/errors.ts';
import { pathKey } from './fs-util.ts';
import type { SessionIndex } from './sessions/session-index.ts';
import type { AppSettingsStore } from './settings.ts';
import type { WorktreeStore } from './worktrees.ts';

/** Project folders and their display records. */
export class ProjectRegistry {
  readonly #settings: Pick<AppSettingsStore, 'trustOf'>;
  readonly #index: Pick<SessionIndex, 'list'>;
  readonly #worktrees: Pick<WorktreeStore, 'projectOf'>;
  /** Folders picked in this run, most recent first. */
  #picked: string[] = [];

  /**
   * @param settings Trust decisions.
   * @param index Sessions on disk.
   * @param worktrees Maps a picked worktree folder to its project.
   */
  constructor(settings: Pick<AppSettingsStore, 'trustOf'>, index: Pick<SessionIndex, 'list'>, worktrees: Pick<WorktreeStore, 'projectOf'>) {
    this.#settings = settings;
    this.#index = index;
    this.#worktrees = worktrees;
  }

  /**
   * Makes a folder from the folder dialog known. It is kept as its realpath, the path pi runs in
   * and trust decisions are keyed by, so a folder picked through a symlink is one project. A
   * session worktree's folder stands for its project.
   * @param folder Absolute folder.
   * @returns The folder as kept.
   */
  async remember(folder: string): Promise<string> {
    const resolved = this.#worktrees.projectOf(await realpath(folder).catch(() => path.resolve(folder)));
    const key = pathKey(resolved);
    this.#picked = [resolved, ...this.#picked.filter((p) => pathKey(p) !== key)];
    return resolved;
  }

  /** Known folders, picked ones first (most recent first), then session folders; one per `pathKey`. */
  list(): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    const add = (p: string) => {
      const key = pathKey(p);
      if (seen.has(key)) return;
      seen.add(key);
      out.push(p);
    };
    for (const p of this.#picked) add(p);
    for (const s of this.#index.list()) if (s.kind === 'project') add(s.project);
    return out;
  }

  /**
   * The known folder a path names.
   * @param folder Absolute path from the renderer.
   * @returns The folder as stored; throws `not-found` for an unknown folder.
   */
  resolve(folder: string): string {
    const key = pathKey(folder);
    const match = this.list().find((p) => pathKey(p) === key);
    if (!match) throw new AppFailure('not-found', `${folder} is not a known project; pick it first`);
    return match;
  }

  /**
   * A known project folder, or the folder a worktree session works in ("@" files of that session).
   * @param folder Absolute path from the renderer.
   * @returns The folder as stored; throws `not-found` otherwise.
   */
  resolveWorkFolder(folder: string): string {
    const key = pathKey(folder);
    const tree = this.#index.list().find((s) => s.worktree && pathKey(s.cwd) === key);
    return tree ? tree.cwd : this.resolve(folder);
  }

  /**
   * The record shown in pickers.
   * @param folder Absolute folder.
   */
  async info(folder: string): Promise<ProjectInfo> {
    const [dir, piDir] = await Promise.all([stat(folder).catch(() => null), stat(path.join(folder, '.pi')).catch(() => null)]);
    const exists = dir?.isDirectory() === true;
    const hasPiDir = exists && piDir !== null;
    return { path: folder, name: path.basename(folder) || folder, exists, hasPiDir, trust: hasPiDir ? (this.#settings.trustOf(folder) ?? 'unset') : 'not-needed' };
  }

  /** Records of every known folder. */
  infos(): Promise<ProjectInfo[]> {
    return Promise.all(this.list().map((p) => this.info(p)));
  }
}
