/**
 * The diffs of the Changes panel: a session's own from its checkpoints, the repository's from git.
 *
 * A sandboxed session's folders are the agent's to write: git runs in its container, and a file
 * there is read only where it really lies in them (a link may point anywhere on the host).
 */
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Branch, ChangeRefs, ChangeScope, ChangeSet, Commit, FileChange } from '../shared/changes.ts';
import type { CheckpointInfo } from '../shared/checkpoints.ts';
import { diffStats, lineDiff, parsePatch, toHunks, type Hunk } from '../shared/diff.ts';
import { AppFailure } from '../shared/errors.ts';
import type { CheckpointService } from './checkpoints.ts';
import { isBinary, isPathInside, pathKey } from './fs-util.ts';
import { hostPath } from './sandbox/guest-path.ts';
import { gitBranches, READ_FLAGS, type GitRunner } from './worktrees.ts';

/** Larger files are listed without a diff. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILE_LINES = 20_000;
const MAX_FILES = 1000;
/** Untracked content read for one list. */
const MAX_UNTRACKED_BYTES = 16 * 1024 * 1024;
/** Commits of the branch offered, and of those before it. */
const OWN_COMMITS = 500;
const EARLIER_COMMITS = 100;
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
}

const GIT = [...READ_FLAGS, '--literal-pathspecs', '-c', 'core.quotePath=false'];
/** The user's diff settings would change the format; git treats a file above the threshold as binary. */
const DIFF = [...GIT, '-c', 'diff.suppressBlankEmpty=false', '-c', `core.bigFileThreshold=${MAX_FILE_BYTES}`,
  'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--inter-hunk-context=0', '--submodule=short', '--ignore-submodules=dirty', '-M'];

/** One file of `git diff`; names are relative to the repository. */
export interface GitFile {
  path: string;
  oldPath: string | null;
  status: FileChange['status'];
  binary: boolean;
  hunks: Hunk[];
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

/** The name in `diff --git a/x b/x`, the only place of it for a file without hunks (binary, empty, another mode). */
function nameOfBoth(rest: string): string {
  const half = rest.slice((rest.length + 1) / 2);
  return unquote(half).slice(2);
}

function parseSection(lines: string[]): GitFile {
  const start = lines.findIndex((line) => line.startsWith('@@ '));
  const header = start < 0 ? lines : lines.slice(0, start);
  const field = (prefix: string) => header.find((line) => line.startsWith(prefix))?.slice(prefix.length);
  const side = (prefix: string) => {
    const name = field(prefix);
    return name === undefined || name === '/dev/null' ? null : unquote(name).slice(2);
  };
  const renamed = field('rename from ');
  const hunks: Hunk[] = [];
  for (let at = start; at >= 0 && at < lines.length;) {
    let end = at + 1;
    while (end < lines.length && !lines[end]!.startsWith('@@ ')) end++;
    const [, oldStart, newStart, section] = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(lines[at]!) ?? [];
    hunks.push({ oldStart: Number(oldStart), newStart: Number(newStart), section: section ?? '', lines: parsePatch(lines.slice(at, end).join('\n')).slice(1) });
    at = end;
  }
  return {
    path: renamed !== undefined ? unquote(field('rename to ')!) : side('+++ ') ?? side('--- ') ?? nameOfBoth(lines[0]!.slice('diff --git '.length)),
    oldPath: renamed !== undefined ? unquote(renamed) : null,
    status: renamed !== undefined ? 'renamed' : field('new file mode ') !== undefined ? 'added' : field('deleted file mode ') !== undefined ? 'deleted' : 'modified',
    binary: header.some((line) => line.startsWith('Binary files ')),
    hunks,
  };
}

export function parseGitDiff(text: string): GitFile[] {
  const sections: string[][] = [];
  for (const line of text.replace(/\n$/, '').split('\n')) {
    // Lines of file content start with a space, a sign or a backslash.
    if (line.startsWith('diff --git ')) sections.push([line]);
    // In a conflict git names the file once more, without a diff.
    else if (!line.startsWith('* Unmerged path ')) sections.at(-1)?.push(line);
  }
  const files = new Map<string, GitFile>();
  for (const f of sections.map(parseSection)) {
    // A file that became a link, or the reverse, is a deletion and an addition of one path.
    const same = files.get(f.path);
    files.set(f.path, same ? { ...same, status: 'modified', binary: same.binary || f.binary, hunks: [...same.hunks, ...f.hunks] } : f);
  }
  return [...files.values()];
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

const branchOf = (ref: string): Branch => ({ ref, name: ref.replace(/^refs\/(?:heads|remotes)\//, '') });

const byPath = (a: FileChange, b: FileChange) => a.path.localeCompare(b.path);

function changeSet(scope: ChangeScope, files: FileChange[], rest: Partial<ChangeSet> = {}): ChangeSet {
  return { scope, base: null, commit: null, files: files.sort(byPath).slice(0, MAX_FILES), omitted: Math.max(0, files.length - MAX_FILES), ...rest };
}

interface Repository { folder: ChangesFolder; root: string; git: (args: string[]) => Promise<string> }

export class ChangesService {
  readonly #d: ChangesDeps;
  /** By session and checkpoint, the last used last; `change` is null for a file that is as it was. */
  readonly #diffs = new Map<string, { stamp: string; change: FileChange | null }>();

  constructor(deps: ChangesDeps) {
    this.#d = deps;
  }

  /** @param ref For `branch` the branch to compare with, for `commit` its id. */
  async list(sessionId: string, scope: ChangeScope, ref?: string): Promise<ChangeSet> {
    const folder = this.#d.folderOf(sessionId);
    const repo = scope === 'session' ? null : await this.#repository(folder);
    if (!repo) return changeSet('session', await this.#fromCheckpoints(sessionId, folder));
    if (scope === 'commit') return this.#ofCommit(repo, ref ?? 'HEAD');
    const base = scope === 'branch' ? await this.#base(repo, ref) : null;
    // Not the last commit instead: the panel would name a branch it does not compare with.
    if (ref !== undefined && scope === 'branch' && !base) return changeSet(scope, []);
    const from = base?.commit ?? (await this.#read(repo, ['rev-parse', '--verify', '--quiet', 'HEAD'])) ?? (await this.#emptyTree(repo));
    const [listed, untracked] = await Promise.all([this.#diff(repo, [from]), this.#untracked(repo)]);
    // `git rm --cached` makes a file deleted for git and untracked at once: it is there, so it is shown as that.
    const there = new Set(untracked.map((f) => f.id));
    return changeSet(scope, [...listed.filter((f) => !there.has(f.path)).map((f) => this.#ofGit(repo, f)), ...untracked], { base: base?.branch ?? null });
  }

  async text(sessionId: string, scope: ChangeScope, id: string, ref = 'HEAD'): Promise<string | null> {
    const folder = this.#d.folderOf(sessionId);
    if (scope === 'session') {
      const cp = (await this.#d.checkpoints.list(sessionId)).find((c) => c.path === id);
      return cp ? (await currentText(folder.confined ? hostPath(id) : id, folder.confined, true)).text : null;
    }
    const repo = await this.#repository(folder);
    if (!repo) return null;
    if (scope === 'commit') return repo.git([...GIT, 'show', '--no-textconv', '--no-color', `${ref}:${id}`]).catch(() => null);
    const file = path.join(repo.root, id);
    return isPathInside(repo.root, file) ? (await currentText(file, folder.confined, false)).text : null;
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
    return { folder, root, git: (args) => run(root, args) };
  }

  async #diff(repo: Repository, revisions: string[]): Promise<GitFile[]> {
    return parseGitDiff(await repo.git([...DIFF, ...revisions, '--']));
  }

  /** Where the branch left the default one: the nearer of its local and remote state. */
  async #base(repo: Repository, ref?: string): Promise<{ branch: Branch; commit: string } | null> {
    const read = (args: string[]) => this.#read(repo, args);
    if (ref !== undefined) {
      const commit = await read(['merge-base', 'HEAD', ref]);
      return commit ? { branch: branchOf(ref), commit } : null;
    }
    const { branch, defaultBranch } = await gitBranches(read);
    if (!defaultBranch) return null;
    const [local, remote] = [`refs/heads/${defaultBranch}`, `refs/remotes/origin/${defaultBranch}`];
    const refs = [...((await read(['rev-parse', '--verify', '--quiet', remote])) ? [remote] : []), ...(branch === defaultBranch ? [] : [local])];
    const commit = refs.length > 0 ? await read(['merge-base', 'HEAD', ...refs]) : null;
    return commit ? { branch: branchOf(branch === defaultBranch ? remote : local), commit } : null;
  }

  #read(repo: Repository, args: string[]): Promise<string | null> {
    return repo.git([...GIT, ...args]).then((out) => out.trim(), () => null);
  }

  /** What a repository without commits, and a first commit, are compared with. */
  async #emptyTree(repo: Repository): Promise<string> {
    return (await repo.git([...GIT, 'hash-object', '-t', 'tree', '--stdin'])).trim();
  }

  async #log(repo: Repository, args: string[], own: boolean): Promise<Commit[]> {
    const out = await this.#read(repo, ['log', '--no-show-signature', '--no-color', '-z', '--format=%H %s', ...args, '--']);
    return (out ?? '').split('\0').map((line) => line.trim()).filter(Boolean).map((line) => ({ sha: line.split(' ', 1)[0]!, subject: line.slice(line.indexOf(' ') + 1), own }));
  }

  /** A merge is shown as what it brought into the branch: against its first parent. */
  async #ofCommit(repo: Repository, sha: string): Promise<ChangeSet> {
    const [commit] = await this.#log(repo, ['-1', sha], true);
    if (!commit) return changeSet('commit', []);
    const parent = await this.#read(repo, ['rev-parse', '--verify', '--quiet', `${commit.sha}^`]);
    const files = await this.#diff(repo, [parent ?? (await this.#emptyTree(repo)), commit.sha]);
    return changeSet('commit', files.map((f) => this.#ofGit(repo, f)), { commit });
  }

  async refs(sessionId: string, chosen?: string): Promise<ChangeRefs | null> {
    const repo = await this.#repository(this.#d.folderOf(sessionId));
    if (!repo) return null;
    const [names, fallback, base] = await Promise.all([
      // `origin/HEAD` only points at another one.
      this.#read(repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname) %(symref)', 'refs/heads', 'refs/remotes']),
      this.#base(repo),
      chosen === undefined ? null : this.#base(repo, chosen),
    ]);
    const all = (names ?? '').split('\n').map((line) => line.trim()).filter((line) => line && !line.includes(' '));
    const refs = [...all.filter((r) => r.startsWith('refs/heads/')), ...all.filter((r) => !r.startsWith('refs/heads/'))];
    const from = (base ?? fallback)?.commit;
    const [own, earlier] = await Promise.all([
      from ? this.#log(repo, [`-${OWN_COMMITS}`, `${from}..HEAD`], true) : [],
      this.#log(repo, [`-${EARLIER_COMMITS}`, from ?? 'HEAD'], false),
    ]);
    return { branches: refs.map(branchOf), base: fallback?.branch ?? null, commits: [...own, ...earlier] };
  }

  #ofGit(repo: Repository, f: GitFile): FileChange {
    const abs = path.join(repo.root, f.path);
    const cwd = repo.folder.cwd;
    return withHunks({
      id: f.path, path: relative(cwd, abs), file: abs, oldPath: f.oldPath === null ? null : relative(cwd, path.join(repo.root, f.oldPath)),
      status: f.status, note: f.binary ? 'binary' : null, checkpoint: null,
    }, f.hunks);
  }

  async #untracked(repo: Repository): Promise<FileChange[]> {
    const out: FileChange[] = [];
    let bytes = 0;
    for (const listed of (await repo.git([...GIT, 'ls-files', '--others', '--exclude-standard', '-z'])).split('\0')) {
      if (!listed) continue;
      // A folder with a repository of its own ends with `/`; git shows nothing of what is in it.
      const nested = listed.endsWith('/');
      // Without it, as a diff names a submodule: `git rm --cached` makes one deleted and untracked at once.
      const name = nested ? listed.slice(0, -1) : listed;
      const abs = path.join(repo.root, name);
      const content = nested ? noText('repository') : bytes > MAX_UNTRACKED_BYTES || out.length >= MAX_FILES ? noText('too-large') : await currentText(abs, repo.folder.confined, false);
      // Deleted since it was listed.
      if (!exists(content)) continue;
      bytes += content.text?.length ?? 0;
      out.push(withHunks({
        id: name, path: relative(repo.folder.cwd, abs), file: abs, oldPath: null, status: 'added', note: content.note, checkpoint: null,
      }, content.text === null ? [] : toHunks(lineDiff(null, content.text, true))));
    }
    return out;
  }

  /** What the agent's calls made of each file, all of them together: from before the first one to now. */
  async #fromCheckpoints(sessionId: string, folder: ChangesFolder): Promise<FileChange[]> {
    const firsts = new Map<string, CheckpointInfo>();
    for (const cp of await this.#d.checkpoints.list(sessionId)) {
      if (!cp.reverted && !firsts.has(pathKey(cp.path))) firsts.set(pathKey(cp.path), cp);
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
    const hunks = note ? [] : toHunks(lineDiff(old.text, now.text, true));
    if (!note && cp.existed && exists(now) && hunks.length === 0) return null;
    return withHunks({
      id: cp.path, path: relative(folder.cwd, file), file, oldPath: null, status: !cp.existed ? 'added' : exists(now) ? 'modified' : 'deleted',
      note, checkpoint: old.note === 'no-snapshot' ? null : cp.id,
    }, hunks);
  }

  async #before(sessionId: string, cp: CheckpointInfo): Promise<Content> {
    // A branch of nullcode 0.12 and older may have lost its blobs with the session it was made from.
    const before = cp.skipped ? null : await this.#d.checkpoints.content(sessionId, cp.id).catch(() => null);
    if (!before) return noText('no-snapshot');
    if (!before.existed) return ABSENT;
    if (before.binary) return noText('binary');
    return before.text === null ? noText('too-large') : textOf(before.text);
  }
}
