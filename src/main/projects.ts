/**
 * Known project folders: the folders the user picked (app settings) plus the working directories
 * of project sessions on disk. The renderer may name only these as projects (IPC confinement).
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { ProjectInfo } from '../shared/api.ts';
import { AppFailure } from '../shared/errors.ts';
import { pathKey } from './fs-util.ts';
import type { SessionIndex } from './sessions/session-index.ts';
import type { AppSettingsStore } from './settings.ts';

/** Project folders and their display records. */
export class ProjectRegistry {
  readonly #settings: Pick<AppSettingsStore, 'get' | 'trustOf'>;
  readonly #index: Pick<SessionIndex, 'list'>;

  /**
   * @param settings Picked folders and trust decisions.
   * @param index Sessions on disk.
   */
  constructor(settings: Pick<AppSettingsStore, 'get' | 'trustOf'>, index: Pick<SessionIndex, 'list'>) {
    this.#settings = settings;
    this.#index = index;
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
    for (const p of this.#settings.get().projects) add(p);
    for (const s of this.#index.list()) if (s.kind === 'project') add(s.cwd);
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
