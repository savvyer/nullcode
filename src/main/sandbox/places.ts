/**
 * Where sessions live. A place is a sessions folder with the worktrees and the pi agent dir that go
 * with it: one for sessions on the host (`<userData>/sessions`, `worktrees`, `pi`) and one per
 * sandboxed project, with the same layout in `<userData>/sandboxes/<name>/`. A sandbox's container
 * sees its own place and never the others, so the transcripts of other projects stay out of it.
 *
 * The folder a session file lies in is the only record that the session is sandboxed. pi writes
 * forks and clones next to their parent, so they stay in the same place.
 *
 * pi in a container names files by the container's paths (src/main/sandbox/guest-path.ts).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { isRecord } from '../../shared/guards.ts';
import { isPathInside, pathKey, samePath, writeFileAtomic } from '../fs-util.ts';
import type { DataPaths } from '../paths.ts';
import { WorktreeStore, type WorktreeRef } from '../worktrees.ts';

export interface Sandbox {
  /** Folder name in `sandboxes/`, also part of the container's name. */
  name: string;
  root: string;
  /** The project folder, or the parent of the folders of sessions without one. */
  project: string;
}

export interface Place {
  /** null for the host. */
  sandbox: Sandbox | null;
  sessionsDir: string;
  agentDir: string;
  worktrees: WorktreeStore;
}

const RECORD = 'sandbox.json';

/** `<readable>-<hash>`: the hash keeps projects with the same folder name apart. */
export function sandboxName(project: string): string {
  const readable = path.basename(project).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project';
  return `${readable}-${createHash('sha256').update(pathKey(project)).digest('hex').slice(0, 10)}`;
}

export class Places {
  readonly host: Place;
  readonly #sandboxesDir: string;
  /** By `pathKey` of the sessions folder. */
  readonly #sandboxes = new Map<string, Place>();

  constructor(paths: Pick<DataPaths, 'sessionsDir' | 'agentDir' | 'worktreesDir' | 'sandboxesDir'>) {
    this.host = { sandbox: null, sessionsDir: paths.sessionsDir, agentDir: paths.agentDir, worktrees: new WorktreeStore(paths.worktreesDir) };
    this.#sandboxesDir = paths.sandboxesDir;
    let names: string[] = [];
    try {
      names = readdirSync(this.#sandboxesDir);
    } catch {
      // No sandbox yet.
    }
    for (const name of names) {
      try {
        const record: unknown = JSON.parse(readFileSync(path.join(this.#sandboxesDir, name, RECORD), 'utf8'));
        if (isRecord(record) && typeof record['project'] === 'string') this.#add(name, record['project']);
      } catch {
        // Not a sandbox's folder.
      }
    }
  }

  #add(name: string, project: string): Place {
    const root = path.join(this.#sandboxesDir, name);
    const place: Place = {
      sandbox: { name, root, project },
      sessionsDir: path.join(root, 'sessions'),
      agentDir: path.join(root, 'pi'),
      // A container knows a Windows checkout by another path, so absolute links would break there.
      worktrees: new WorktreeStore(path.join(root, 'worktrees'), { relativeLinks: process.platform === 'win32' }),
    };
    this.#sandboxes.set(pathKey(place.sessionsDir), place);
    return place;
  }

  all(): Place[] {
    return [this.host, ...this.#sandboxes.values()];
  }

  /** The place of a sessions folder (a session file's folder, a process's `--session-dir`). */
  of(sessionsDir: string): Place {
    return this.#sandboxes.get(pathKey(sessionsDir)) ?? this.host;
  }

  /** The sandbox of a project, made on first use. */
  async sandboxOf(project: string): Promise<Place> {
    const find = () => [...this.#sandboxes.values()].find((p) => samePath(p.sandbox!.project, project));
    const found = find();
    if (found) return found;
    const name = sandboxName(project);
    const root = path.join(this.#sandboxesDir, name);
    // Before it can be found: a container made meanwhile would lack them.
    for (const dir of ['sessions', 'pi', 'worktrees']) await mkdir(path.join(root, dir), { recursive: true });
    await writeFileAtomic(path.join(root, RECORD), JSON.stringify({ project }));
    return find() ?? this.#add(name, project);
  }

  #worktreesOf(cwd: string): WorktreeStore {
    return (this.all().find((p) => isPathInside(p.worktrees.dir, cwd)) ?? this.host).worktrees;
  }

  /** The worktree a folder lies in, of any place (`WorktreeStore.of`). */
  worktreeOf(cwd: string): WorktreeRef | null {
    return this.#worktreesOf(cwd).of(cwd);
  }

  projectOf(cwd: string): string {
    return this.worktreeOf(cwd)?.project ?? cwd;
  }

  allWorktrees(): WorktreeRef[] {
    return this.all().flatMap((p) => p.worktrees.all());
  }

  removeWorktree(ref: WorktreeRef): Promise<void> {
    return this.#worktreesOf(ref.root).remove(ref);
  }
}
