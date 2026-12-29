/**
 * Where sessions live. A place is a sessions folder with the worktrees and the pi agent dir that go
 * with it: one for sessions on the host (`<userData>/sessions`, `worktrees`, `pi`) and one per
 * sandboxed project, with the same layout in `<userData>/sandboxes/<name>/`. A sandbox's container
 * sees its own place and never the others, so the transcripts of other projects stay out of it.
 *
 * The container writes to `sessions` and `worktrees` only: what the host finds there is the agent's
 * word, never a reason to touch a file elsewhere. `sandbox.json` is out of its sight, and `pi` is
 * read-only there.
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
import type { WorktreeLoss } from '../../shared/api.ts';
import { AppFailure } from '../../shared/errors.ts';
import { isRecord } from '../../shared/guards.ts';
import { isPathInside, pathKey, samePath, writeFileAtomic } from '../fs-util.ts';
import { dataPaths, type DataPaths } from '../paths.ts';
import { gitOrNull, WorktreeStore, type WorktreeRef } from '../worktrees.ts';

export interface Sandbox {
  /** Folder name in `sandboxes/`, also part of the container's name. */
  name: string;
  root: string;
  /** The project folder, or the parent of the folders of sessions without one. */
  project: string;
  /**
   * The folders of the project its container gets (`projectFolders`), as they were before any agent
   * ran in it; null until its first start.
   */
  folders: string[] | null;
}

export interface Place {
  /** null for the host. */
  sandbox: Sandbox | null;
  sessionsDir: string;
  agentDir: string;
  worktrees: WorktreeStore;
}

/** Runs git in the container of a sandbox's place; paths are the host's. */
export type SandboxGit = (place: Place, cwd: string, args: string[]) => Promise<string>;

const RECORD = 'sandbox.json';

const writeRecord = (root: string, project: string, folders: string[] | null) => writeFileAtomic(path.join(root, RECORD), JSON.stringify({ project, ...(folders ? { folders } : {}) }));

export async function pinFolders(sandbox: Sandbox, folders: string[]): Promise<void> {
  await writeRecord(sandbox.root, sandbox.project, folders);
  sandbox.folders = folders;
}

/**
 * The folders of the project a container gets. A repository is mounted whole; a linked worktree or
 * submodule keeps its git data elsewhere, which comes too. git answers from files the agent can
 * write, so the answer counts only once (`Sandbox.folders`).
 * @param secret Folders a sandbox must never see whole (the home folder, userData): a repository
 *   around one of them is not mounted, only the project folder in it.
 */
export async function projectFolders(project: string, secret: readonly string[]): Promise<string[]> {
  const holds = (folder: string) => secret.find((s) => isPathInside(folder, s));
  const held = holds(project);
  if (held) throw new AppFailure('sandbox-failed', `${project} holds ${held}: a sandbox would see all of it`);
  const found = await gitOrNull(project, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir']);
  const [root, common] = found?.split('\n').map((line) => path.resolve(line)) ?? [];
  if (!root || !common || holds(root) || holds(common)) return [project];
  return isPathInside(root, common) ? [root] : [root, common];
}

/** `<readable>-<hash>`: the hash keeps projects with the same folder name apart. */
export function sandboxName(project: string): string {
  const readable = path.basename(project).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32) || 'project';
  return `${readable}-${createHash('sha256').update(pathKey(project)).digest('hex').slice(0, 10)}`;
}

export class Places {
  readonly host: Place;
  readonly #sandboxesDir: string;
  readonly #git: SandboxGit;
  /** By `pathKey` of the sessions folder. */
  readonly #sandboxes = new Map<string, Place>();

  constructor(paths: Pick<DataPaths, 'sessionsDir' | 'agentDir' | 'worktreesDir' | 'sandboxesDir'>, git: SandboxGit) {
    this.#git = git;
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
        if (!isRecord(record) || typeof record['project'] !== 'string' || sandboxName(record['project']) !== name) continue;
        const folders: unknown = record['folders'];
        this.#add(name, record['project'], Array.isArray(folders) && folders.length > 0 && folders.every((f) => typeof f === 'string') ? folders : null);
      } catch {
        // Not a sandbox's folder.
      }
    }
  }

  #add(name: string, project: string, folders: string[] | null): Place {
    const root = path.join(this.#sandboxesDir, name);
    const { sessionsDir, agentDir, worktreesDir } = dataPaths(root);
    const place: Place = {
      sandbox: { name, root, project, folders },
      sessionsDir,
      agentDir,
      worktrees: new WorktreeStore(worktreesDir, { project, git: (cwd, args) => this.#git(place, cwd, args) }),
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
    const { sessionsDir, agentDir, worktreesDir } = dataPaths(root);
    for (const dir of [sessionsDir, agentDir, worktreesDir]) await mkdir(dir, { recursive: true });
    await writeRecord(root, project, null);
    return find() ?? this.#add(name, project, null);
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

  worktreeLoss(ref: WorktreeRef, going: readonly WorktreeRef[]): Promise<WorktreeLoss> {
    return this.#worktreesOf(ref.root).loss(ref, going);
  }

  removeWorktree(ref: WorktreeRef): Promise<void> {
    return this.#worktreesOf(ref.root).remove(ref);
  }
}
