/**
 * The diffs of the Changes panel: a session's own from its checkpoints, the repository's from git.
 *
 * A sandboxed session's folders are the agent's to write: git runs in its container, and a file
 * there is read only where it really lies in them (a link may point anywhere on the host).
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { ChangeAction, ChangeScope, ChangeSet, FileChange } from '../shared/changes.ts';
import type { CheckpointInfo } from '../shared/checkpoints.ts';
import { diffStats, lineDiff, parsePatch, toHunks, type Hunk } from '../shared/diff.ts';
import { AppFailure } from '../shared/errors.ts';
import type { CheckpointService } from './checkpoints.ts';
import { isBinary, isPathInside, pathKey } from './fs-util.ts';
import { hostPath } from './sandbox/guest-path.ts';
import { gitBranches, type GitRunner } from './worktrees.ts';

/** Larger files are listed without a diff. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILE_LINES = 20_000;
const MAX_FILES = 1000;
/** Untracked content read for one list. */
const MAX_UNTRACKED_BYTES = 16 * 1024 * 1024;
/** Paths per git command: Windows limits a command line to 32K characters. */
const PATHS_PER_COMMAND = 100;
/** Session diffs kept, so that one edit does not make those of all other files anew. */
const DIFFS_KEPT = 500;

export interface ChangesFolder {
  cwd: string;
  /** Raw output; null for a session without a project folder (its own may lie in a repository of the home folder). */
  git: GitRunner | null;
  /** Folders of a sandbox that files may be read from; null: anywhere. */
  confined: string[] | null;
}

export interface ChangesDeps {
  folderOf: (sessionId: string) => ChangesFolder;
  checkpoints: Pick<CheckpointService, 'list' | 'content'>;
  /** Throws while the session's agent works. */
  requireIdle: (sessionId: string) => void;
}

/** `fsmonitor` names a program a repository's config could start at every read. */
const GIT = ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false'];
/** The user's diff settings would change the format; git treats a file above the threshold as binary. */
const DIFF = [...GIT, '-c', 'diff.suppressBlankEmpty=false', '-c', `core.bigFileThreshold=${MAX_FILE_BYTES}`,
  'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--inter-hunk-context=0', '--submodule=short', '--ignore-submodules=dirty', '-M'];

/** After `git add -N` git would see a rename here, of which staging the new name takes only half. */
const UNSTAGED = ['--no-renames'];

/** One file of `git diff`; names are relative to the repository. */
export interface GitFile {
  path: string;
  oldPath: string | null;
  status: FileChange['status'];
  binary: boolean;
  hunks: Hunk[];
  /** Patches that apply one hunk alone, by hunk id. */
  patches: Map<string, string>;
}

/** A name in a patch header: git quotes one with special characters like a C string, bytes in octal. */
function unquote(name: string): string {
  if (!name.startsWith('"')) return name.replace(/\t$/, '');
  const escapes: Record<string, string> = { a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r' };
  const bytes = name.slice(1, name.lastIndexOf('"')).split(/(\\[0-7]{3}|\\.)/s).filter(Boolean).map((part) => {
    if (!part.startsWith('\\')) return Buffer.from(part);
    return /^\\[0-7]{3}$/.test(part) ? Buffer.from([parseInt(part.slice(1), 8)]) : Buffer.from(escapes[part[1]!] ?? part[1]!);
  });
  return Buffer.concat(bytes).toString('utf8');
}

const conflictFile = (name: string): GitFile => ({ path: unquote(name), oldPath: null, status: 'conflict', binary: false, hunks: [], patches: new Map() });

/** The name in `diff --git a/x b/x`, the only place of it for a file without hunks (binary, empty, another mode). */
function nameOfBoth(rest: string): string {
  const half = rest.slice((rest.length + 1) / 2);
  return unquote(half).slice(2);
}

function parseSection(lines: string[]): GitFile {
  const first = lines[0]!;
  const combined = /^diff --(?:cc|combined) (.*)$/.exec(first);
  if (combined) return conflictFile(combined[1]!);
  const start = lines.findIndex((line) => line.startsWith('@@ '));
  const header = start < 0 ? lines : lines.slice(0, start);
  const field = (prefix: string) => header.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  const side = (prefix: string) => {
    const name = field(prefix);
    return name === undefined || name === '/dev/null' ? null : unquote(name).slice(2);
  };
  const renamed = field('rename from ');
  const file: GitFile = {
    path: renamed !== undefined ? unquote(field('rename to ')!) : side('+++ ') ?? side('--- ') ?? nameOfBoth(first.slice('diff --git '.length)),
    oldPath: renamed !== undefined ? unquote(renamed) : null,
    status: renamed !== undefined ? 'renamed' : field('new file mode ') !== undefined ? 'added' : field('deleted file mode ') !== undefined ? 'deleted' : 'modified',
    binary: header.some((line) => line.startsWith('Binary files ')),
    hunks: [],
    patches: new Map(),
  };
  // A changed mode goes with the whole file, not with one of its hunks.
  const applyHeader = header.filter((line) => !/^(old|new) mode /.test(line)).join('\n');
  for (let at = start; at >= 0 && at < lines.length;) {
    let end = at + 1;
    while (end < lines.length && !lines[end]!.startsWith('@@ ')) end++;
    const raw = lines.slice(at, end).join('\n');
    const [, oldStart, newStart, section] = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(lines[at]!) ?? [];
    // Bytes that are not UTF-8 were lost in reading: such a hunk would stage other content. The section is
    // left out of the id: it comes from the lines above, which another hunk may change.
    const id = renamed !== undefined || raw.includes('\ufffd') ? null : createHash('sha1').update([oldStart, newStart, ...lines.slice(at + 1, end)].join('\n')).digest('hex');
    file.hunks.push({ id, oldStart: Number(oldStart), newStart: Number(newStart), section: section ?? '', lines: parsePatch(raw).slice(1) });
    if (id) file.patches.set(id, `${applyHeader}\n${raw}\n`);
    at = end;
  }
  return file;
}

export function parseGitDiff(text: string): GitFile[] {
  const files: GitFile[] = [];
  let section: string[] = [];
  const flush = () => {
    if (section.length > 0) files.push(parseSection(section));
    section = [];
  };
  // Lines of file content start with a space, a sign or a backslash.
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const unmerged = /^\* Unmerged path (.*)$/.exec(line);
    if (unmerged) {
      flush();
      files.push(conflictFile(unmerged[1]!));
    } else if (line.startsWith('diff --')) {
      flush();
      section = [line];
    } else if (section.length > 0) section.push(line);
  }
  flush();
  // A file that became a link, or the reverse, is a deletion and an addition of one path.
  const byName = new Map<string, GitFile>();
  for (const f of files) {
    const same = byName.get(f.path);
    byName.set(f.path, same ? { ...same, status: 'modified', binary: same.binary || f.binary, hunks: [...same.hunks, ...f.hunks].map((h) => ({ ...h, id: null })), patches: new Map() } : f);
  }
  return [...byName.values()];
}

/** A file's text, or why there is none to show. */
interface Content { text: string | null; note: FileChange['note'] }
/** No such file. */
const ABSENT: Content = { text: null, note: null };
const exists = (c: Content) => c.text !== null || c.note !== null;
const textOf = (text: string): Content => ({ text, note: null });
const noText = (note: NonNullable<FileChange['note']>): Content => ({ text: null, note });

async function currentText(file: string, confined: string[] | null, followLink: boolean): Promise<Content> {
  try {
    if (!followLink && (await lstat(file)).isSymbolicLink()) return textOf(await readlink(file));
    const real = await realpath(file);
    if (confined && !confined.some((folder) => isPathInside(folder, real))) return noText('unreadable');
    const info = await stat(real);
    if (!info.isFile()) return noText('unreadable');
    if (info.size > MAX_FILE_BYTES) return noText('too-large');
    const data = await readFile(real);
    return isBinary(data) ? noText('binary') : textOf(data.toString('utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? ABSENT : noText('unreadable');
  }
}

/** Whether a folder on the way to a file of the repository is something else now. Windows says ENOENT for a path through a file. */
async function parentTaken(root: string, name: string): Promise<boolean> {
  const parts = name.split('/').slice(0, -1);
  for (let i = 1; i <= parts.length; i++) {
    const info = await lstat(path.join(root, ...parts.slice(0, i))).catch(() => null);
    if (!info) return false;
    if (!info.isDirectory()) return true;
  }
  return false;
}

/** Tells whether a file is the one it was, without reading it. */
async function stampOf(file: string): Promise<string> {
  const info = await stat(file, { bigint: true }).catch(() => null);
  return info ? `${info.ino}:${info.size}:${info.mtimeNs}` : '';
}

/** Git's names use `/` everywhere. */
function relative(cwd: string, file: string): string {
  const rel = path.relative(cwd, file);
  return path.isAbsolute(rel) ? file : rel.split(path.sep).join('/');
}

function withHunks(file: Omit<FileChange, 'hunks' | 'add' | 'del'>, hunks: Hunk[]): FileChange {
  const lines = hunks.flatMap((h) => h.lines);
  const stats = diffStats(lines);
  return lines.length > MAX_FILE_LINES ? { ...file, ...stats, hunks: [], note: 'too-large' } : { ...file, ...stats, hunks };
}

const byPath = (a: FileChange, b: FileChange) => a.path.localeCompare(b.path);

function changeSet(files: FileChange[], rest: Partial<ChangeSet> = {}): ChangeSet {
  return { available: true, base: null, files: files.sort(byPath).slice(0, MAX_FILES), omitted: Math.max(0, files.length - MAX_FILES), ...rest };
}

interface Repository { folder: ChangesFolder; root: string; git: (args: string[], input?: string) => Promise<string> }

export class ChangesService {
  readonly #d: ChangesDeps;
  /** By session and checkpoint, the last used last; `change` is null for a file that is as it was. */
  readonly #diffs = new Map<string, { stamp: string; change: FileChange | null }>();

  constructor(deps: ChangesDeps) {
    this.#d = deps;
  }

  async list(sessionId: string, scope: ChangeScope): Promise<ChangeSet> {
    const folder = this.#d.folderOf(sessionId);
    if (scope === 'turn' || scope === 'session') return changeSet(await this.#fromCheckpoints(sessionId, folder, scope));
    const repo = await this.#repository(folder);
    if (!repo) return changeSet([], { available: false });
    if (scope === 'staged') return changeSet((await this.#diff(repo, ['--cached'])).map((f) => this.#ofGit(repo, f)));
    const base = scope === 'branch' ? await this.#base(repo) : null;
    if (scope === 'branch' && !base) return changeSet([]);
    const [tracked, untracked] = await Promise.all([this.#diff(repo, base ? [base.commit] : UNSTAGED), this.#untracked(repo)]);
    const ofIndex = (f: GitFile): FileChange => ({ ...this.#ofGit(repo, f), untracked: scope === 'unstaged' && f.status === 'added' });
    return changeSet([...tracked.map(ofIndex), ...untracked], { base: base?.name ?? null });
  }

  /** Works on the diff as it is now, so nothing is discarded that the panel did not list. */
  async apply(sessionId: string, action: ChangeAction, ids: string[], hunkId?: string): Promise<void> {
    if (action === 'discard') this.#d.requireIdle(sessionId);
    const repo = await this.#repository(this.#d.folderOf(sessionId));
    if (!repo) throw new AppFailure('not-found', 'the session\'s folder is in no git repository');
    const gone = () => new AppFailure('conflict', 'the changes are not what they were when listed');
    const side = action === 'unstage' ? ['--cached'] : UNSTAGED;
    if (hunkId !== undefined) {
      const patch = (await this.#diff(repo, side, ids))[0]?.patches.get(hunkId);
      if (!patch || ids.length !== 1) throw gone();
      const how = { stage: ['--cached'], unstage: ['--cached', '-R'], discard: ['-R'] }[action];
      await repo.git([...GIT, 'apply', '--whitespace=nowarn', ...how, '-'], patch);
      return;
    }
    const known = new Map((await this.#diff(repo, side)).map((f) => [f.path, f]));
    const untracked = new Set(action === 'unstage' ? [] : await this.#untrackedNames(repo));
    if (ids.some((id) => !known.has(id) && !untracked.has(id))) throw gone();
    // Out of the index, a conflict would be an ordinary change with markers in it.
    if (action !== 'stage' && ids.some((id) => known.get(id)?.status === 'conflict')) throw new AppFailure('conflict', 'resolve the merge conflict first');
    const run = async (args: string[], paths: string[]) => {
      for (let i = 0; i < paths.length; i += PATHS_PER_COMMAND) await repo.git([...GIT, ...args, '--', ...paths.slice(i, i + PATHS_PER_COMMAND)]);
    };
    if (action === 'stage') return run(['add', '-A'], ids);
    if (action === 'unstage') return run(['reset', '-q'], [...ids, ...ids.flatMap((id) => known.get(id)!.oldPath ?? [])]);
    // git restores a deleted file over anything: a folder at its path goes with all that is in it, and so does a file in place of its folder.
    for (const id of ids) {
      if (known.get(id)?.status !== 'deleted') continue;
      const there = await lstat(path.join(repo.root, id)).then(() => 'EEXIST', (error: NodeJS.ErrnoException) => error.code);
      if (there !== 'ENOENT' || (await parentTaken(repo.root, id))) throw new AppFailure('conflict', `something else is at ${id} now`);
    }
    // Added with `git add -N`: the index has only its name, and restoring it would leave an empty file.
    const named = ids.filter((id) => known.get(id)?.status === 'added');
    await run(['reset', '-q'], named);
    await run(['restore', '--worktree'], ids.filter((id) => known.has(id) && !named.includes(id)));
    await run(['clean', '-f', '-q'], ids.filter((id) => !known.has(id) || named.includes(id)));
  }

  /** The path, once it is known to be in the session's folder or repository. */
  async inside(sessionId: string, file: string): Promise<string> {
    const folder = this.#d.folderOf(sessionId);
    const root = isPathInside(folder.cwd, file) ? folder.cwd : (await this.#repository(folder))?.root;
    if (!root || !isPathInside(root, file)) throw new AppFailure('outside-project', file);
    return path.resolve(file);
  }

  async #repository(folder: ChangesFolder): Promise<Repository | null> {
    const run = folder.git;
    if (!run) return null;
    let failure: unknown;
    const top = await run(folder.cwd, ['rev-parse', '--show-toplevel']).catch((error: unknown) => { failure = error; });
    // Docker is not there, which says nothing about the repository.
    if (failure instanceof AppFailure) throw failure;
    if (!top) return null;
    const root = path.resolve(hostPath(top.replace(/\r?\n$/, '')));
    return { folder, root, git: (args, input) => run(root, args, input) };
  }

  async #diff(repo: Repository, args: string[], paths: string[] = []): Promise<GitFile[]> {
    return parseGitDiff(await repo.git([...DIFF, ...args, '--', ...paths]));
  }

  /** A folder with a repository of its own is named with a `/` at the end; git neither shows nor adds what is in it. */
  async #untrackedNames(repo: Repository): Promise<string[]> {
    return (await repo.git([...GIT, 'ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter((name) => name && !name.endsWith('/'));
  }

  /** Where the branch left the default one: the nearer of its local and remote state. */
  async #base(repo: Repository): Promise<{ name: string; commit: string } | null> {
    const read = (args: string[]) => repo.git([...GIT, ...args]).then((out) => out.trim(), () => null);
    const { branch, defaultBranch } = await gitBranches(read);
    if (!defaultBranch) return null;
    const remote = await read(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}`]);
    const refs = [...(remote ? [`refs/remotes/origin/${defaultBranch}`] : []), ...(branch === defaultBranch ? [] : [`refs/heads/${defaultBranch}`])];
    const commit = refs.length > 0 ? await read(['merge-base', 'HEAD', ...refs]) : null;
    return commit ? { name: branch === defaultBranch ? `origin/${defaultBranch}` : defaultBranch, commit } : null;
  }

  #ofGit(repo: Repository, f: GitFile): FileChange {
    const abs = path.join(repo.root, f.path);
    const cwd = repo.folder.cwd;
    return withHunks({
      id: f.path, path: relative(cwd, abs), file: abs, oldPath: f.oldPath === null ? null : relative(cwd, path.join(repo.root, f.oldPath)),
      status: f.status, untracked: false, note: f.binary ? 'binary' : null, checkpoint: null,
    }, f.hunks);
  }

  async #untracked(repo: Repository): Promise<FileChange[]> {
    const out: FileChange[] = [];
    let bytes = 0;
    for (const name of await this.#untrackedNames(repo)) {
      const abs = path.join(repo.root, name);
      const content = bytes > MAX_UNTRACKED_BYTES || out.length >= MAX_FILES ? noText('too-large') : await currentText(abs, repo.folder.confined, false);
      // Deleted since it was listed.
      if (!exists(content)) continue;
      bytes += content.text?.length ?? 0;
      out.push(withHunks({
        id: name, path: relative(repo.folder.cwd, abs), file: abs, oldPath: null, status: 'added', untracked: true, note: content.note, checkpoint: null,
      }, content.text === null ? [] : toHunks(lineDiff(null, content.text))));
    }
    return out;
  }

  /** What the agent's calls made of each file, all of them together: from before the first one to now. */
  async #fromCheckpoints(sessionId: string, folder: ChangesFolder, scope: 'turn' | 'session'): Promise<FileChange[]> {
    const firsts = new Map<string, CheckpointInfo>();
    for (const cp of await this.#d.checkpoints.list(sessionId)) {
      if (!cp.reverted && (scope === 'session' || cp.lastTurn) && !firsts.has(pathKey(cp.path))) firsts.set(pathKey(cp.path), cp);
    }
    const out: FileChange[] = [];
    for (const cp of firsts.values()) {
      const file = folder.confined ? hostPath(cp.path) : cp.path;
      const key = `${sessionId} ${cp.id}`;
      const stamp = await stampOf(file);
      const known = this.#diffs.get(key);
      const change = known?.stamp === stamp ? known.change : await this.#ofCheckpoint(sessionId, folder, cp, file);
      this.#diffs.delete(key);
      this.#diffs.set(key, { stamp, change });
      if (change) out.push(change);
    }
    while (this.#diffs.size > DIFFS_KEPT) this.#diffs.delete(this.#diffs.keys().next().value!);
    return out;
  }

  /** null for a file that is as it was. */
  async #ofCheckpoint(sessionId: string, folder: ChangesFolder, cp: CheckpointInfo, file: string): Promise<FileChange | null> {
    const [now, old] = await Promise.all([currentText(file, folder.confined, true), this.#before(sessionId, cp)]);
    if (!cp.existed && !exists(now)) return null;
    const note = old.note ?? now.note;
    const hunks = note ? [] : toHunks(lineDiff(old.text, now.text));
    if (!note && cp.existed && exists(now) && hunks.length === 0) return null;
    return withHunks({
      id: cp.path, path: relative(folder.cwd, file), file, oldPath: null, status: !cp.existed ? 'added' : exists(now) ? 'modified' : 'deleted',
      untracked: false, note, checkpoint: old.note === 'no-snapshot' ? null : cp.id,
    }, hunks);
  }

  async #before(sessionId: string, cp: CheckpointInfo): Promise<Content> {
    // The blobs of a branch go with the session it was made from.
    const before = cp.skipped ? null : await this.#d.checkpoints.content(sessionId, cp.id).catch(() => null);
    if (!before) return noText('no-snapshot');
    if (!before.existed) return ABSENT;
    if (before.binary) return noText('binary');
    return before.text === null ? noText('too-large') : textOf(before.text);
  }
}
