/**
 * Index of pi session files `<userData>/sessions/*.jsonl` and those of the sandboxes
 * (src/main/sandbox/places.ts); each folder is flat, and pi has no RPC listing. The sessions' data
 * folders next to them (src/shared/session-data.ts) are not looked at.
 * Each file keeps its parser state, so a file that grew is parsed only from where the last parse
 * ended (src/main/sessions/parse.ts) and an unchanged one (same mtime and size) not at all. The
 * watcher re-stats only the files it reports; `refresh()` without files rescans the folders.
 * Search text is not kept in the index: `search` loads it per file on demand into a bounded LRU
 * cache.
 */
import { watch, type FSWatcher } from 'node:fs';
import { lstat, mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { SearchHit } from '../../shared/api.ts';
import { Emitter } from '../../shared/emitter.ts';
import { errorMessage } from '../../shared/errors.ts';
import type { SessionWorktree } from '../../shared/worktrees.ts';
import { isPathInside, pathKey } from '../fs-util.ts';
import { isNoFolder, type NoFolderPaths } from '../paths.ts';
import type { Places } from '../sandbox/places.ts';
import { hostPath } from '../sandbox/guest-path.ts';
import { parseSessionFile, readSessionText, type ParsedSession, type SessionParseState } from './parse.ts';

export interface IndexedSession extends ParsedSession {
  /** `nofolder` when the cwd is a session's own folder (src/main/paths.ts `isNoFolder`). */
  kind: 'project' | 'nofolder';
  /** Folder the session is listed under: its project for a worktree session, else the cwd. */
  project: string;
  worktree: SessionWorktree | null;
  /** It runs in its project's container. */
  sandbox: boolean;
  /** Parent session id resolved from `parentFile`. */
  parentId: string | null;
}

interface CacheEntry {
  file: string;
  mtimeMs: number;
  size: number;
  ino: number;
  session: ParsedSession | null;
  state: SessionParseState | null;
}

export interface SearchLimits {
  /** Characters of text read per session (default 512 Ki). */
  perSession: number;
  /** Total characters kept across sessions, counting the lowercased copy (default 32 Mi). */
  total: number;
}

export class SessionIndex extends Emitter<{ changed: Record<string, never> }> {
  readonly #places: Pick<Places, 'all' | 'of'>;
  readonly #noFolder: NoFolderPaths;
  readonly #limits: SearchLimits;
  #files = new Map<string, CacheEntry>();
  #byId = new Map<string, IndexedSession>();
  #sorted: IndexedSession[] | null = null;
  #text = new Map<string, { mtimeMs: number; text: string; lower: string }>();
  #textSize = 0;
  /** By `pathKey` of the folder; null until `watch()`. */
  #watchers: Map<string, FSWatcher> | null = null;
  readonly #reported = new Set<string>();
  #reportedAll = false;
  #timer: NodeJS.Timeout | null = null;
  /** Work for the running refresh: everything, or these files (by path key). */
  #pending: 'all' | Map<string, string> = new Map();
  #refreshing: Promise<boolean> | null = null;

  constructor(places: Pick<Places, 'all' | 'of'>, noFolder: NoFolderPaths, limits: Partial<SearchLimits> = {}) {
    super();
    this.#places = places;
    this.#noFolder = noFolder;
    this.#limits = { perSession: limits.perSession ?? 512 * 1024, total: limits.total ?? 32 * 1024 * 1024 };
  }

  /** All sessions, newest activity first (the array is shared until the index changes). */
  list(): readonly IndexedSession[] {
    this.#sorted ??= [...this.#byId.values()].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return this.#sorted;
  }

  get(id: string): IndexedSession | undefined {
    return this.#byId.get(id);
  }

  /**
   * Re-reads session files. Calls during a refresh join it; their work runs before it resolves.
   * @param files Absolute session files to re-stat (new, grown or deleted); omitted rescans every folder.
   * @returns Whether anything changed (and `changed` was emitted).
   */
  refresh(files?: readonly string[]): Promise<boolean> {
    if (!files) this.#pending = 'all';
    else if (this.#pending !== 'all') {
      const dirs = new Set(this.#places.all().map((p) => pathKey(p.sessionsDir)));
      for (const file of files) if (file.endsWith('.jsonl') && dirs.has(pathKey(path.dirname(file)))) this.#pending.set(pathKey(file), path.resolve(file));
    }
    this.#refreshing ??= this.#drain().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  /**
   * Watches the sessions folders (their own entries only: writes in the data folders are not
   * session changes) and re-stats the reported transcripts 250 ms after the last change. Called
   * again, it adds the folders of sandboxes made since.
   */
  async watch(): Promise<void> {
    const watchers = (this.#watchers ??= new Map());
    for (const { sessionsDir } of this.#places.all()) {
      const key = pathKey(sessionsDir);
      if (watchers.has(key)) continue;
      try {
        await mkdir(sessionsDir, { recursive: true });
        // Closed or watched by another call meanwhile.
        if (this.#watchers !== watchers || watchers.has(key)) continue;
        const watcher = watch(sessionsDir, (_event, name) => this.#onReport(sessionsDir, name));
        watcher.on('error', (error) => console.error(`nullcode: session watcher failed: ${error.message}`));
        watchers.set(key, watcher);
      } catch (error) {
        // Watching unsupported here: refreshes after turns still keep the list current.
        console.error(`nullcode: cannot watch sessions: ${errorMessage(error)}`);
      }
    }
  }

  #onReport(dir: string, name: string | null): void {
    if (!name) this.#reportedAll = true;
    else if (name.endsWith('.jsonl')) this.#reported.add(path.join(dir, name));
    else return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      const files = this.#reportedAll ? undefined : [...this.#reported];
      this.#reported.clear();
      this.#reportedAll = false;
      void this.refresh(files);
    }, 250);
  }

  close(): void {
    for (const watcher of this.#watchers?.values() ?? []) watcher.close();
    this.#watchers = null;
    if (this.#timer) clearTimeout(this.#timer);
  }

  /**
   * @param query Case-insensitive substring.
   * @returns Hits, title matches first, then by recency.
   */
  async search(query: string, limit: number): Promise<SearchHit[]> {
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    const sessions = this.list();
    const hits: SearchHit[] = [];
    const titled = new Set<string>();
    for (const s of sessions) {
      const title = s.name ?? s.firstMessage ?? '';
      if (title.toLowerCase().includes(needle)) {
        hits.push({ sessionId: s.id, title, snippet: title, field: 'title' });
        titled.add(s.id);
        if (hits.length >= limit) return hits;
      }
    }
    for (const s of sessions) {
      if (titled.has(s.id)) continue;
      const { text, lower } = await this.#textOf(s);
      const at = lower.indexOf(needle);
      if (at < 0) continue;
      const start = Math.max(0, at - 60);
      const snippet = `${start > 0 ? '…' : ''}${text.slice(start, at + needle.length + 100).replace(/\s+/g, ' ').trim()}…`;
      hits.push({ sessionId: s.id, title: s.name ?? s.firstMessage ?? '', snippet, field: 'text' });
      if (hits.length >= limit) break;
    }
    return hits;
  }

  async transcript(id: string, maxChars: number): Promise<string | null> {
    const s = this.#byId.get(id);
    return s ? readSessionText(s.file, maxChars) : null;
  }

  async #textOf(s: IndexedSession): Promise<{ text: string; lower: string }> {
    const mtimeMs = this.#files.get(pathKey(s.file))?.mtimeMs ?? 0;
    const cached = this.#text.get(s.id);
    if (cached && cached.mtimeMs === mtimeMs) {
      // LRU: re-insert as most recent.
      this.#text.delete(s.id);
      this.#text.set(s.id, cached);
      return cached;
    }
    let text = '';
    try {
      text = (await readSessionText(s.file, this.#limits.perSession)) ?? '';
    } catch {
      // Deleted or unreadable since the last refresh: no text.
    }
    const entry = { mtimeMs, text, lower: text.toLowerCase() };
    if (cached) this.#textSize -= cached.text.length + cached.lower.length;
    this.#text.delete(s.id);
    this.#text.set(s.id, entry);
    this.#textSize += text.length + entry.lower.length;
    for (const [key, value] of this.#text) {
      if (this.#textSize <= this.#limits.total) break;
      this.#text.delete(key);
      this.#textSize -= value.text.length + value.lower.length;
    }
    return entry;
  }

  async #drain(): Promise<boolean> {
    let changed = false;
    while (this.#pending === 'all' || this.#pending.size > 0) {
      const job = this.#pending;
      this.#pending = new Map();
      if (job === 'all') changed = (await this.#scan()) || changed;
      else for (const [key, file] of job) changed = (await this.#update(key, file)) || changed;
    }
    if (!changed) return false;
    this.#rebuild();
    this.emit('changed', {});
    return true;
  }

  async #scan(): Promise<boolean> {
    const seen = new Set<string>();
    let changed = false;
    const files: string[] = [];
    for (const { sessionsDir } of this.#places.all()) {
      try {
        for (const d of await readdir(sessionsDir, { withFileTypes: true })) if (d.isFile() && d.name.endsWith('.jsonl')) files.push(path.join(sessionsDir, d.name));
      } catch {
        // No such folder yet.
      }
    }
    for (const file of files) seen.add(pathKey(file));
    // Stats run concurrently in small groups; parsing happens only for changed files.
    for (let i = 0; i < files.length; i += 32) {
      const results = await Promise.all(files.slice(i, i + 32).map((file) => this.#update(pathKey(file), file)));
      changed = results.includes(true) || changed;
    }
    for (const key of this.#files.keys()) {
      if (!seen.has(key)) {
        this.#files.delete(key);
        changed = true;
      }
    }
    return changed;
  }

  async #update(key: string, file: string): Promise<boolean> {
    const cached = this.#files.get(key);
    let info;
    try {
      info = await lstat(file);
    } catch {
      // Deleted (or not created yet).
      return this.#files.delete(key);
    }
    // As in `#scan`: a container may have made it a link to a file of the host's.
    if (!info.isFile()) return this.#files.delete(key);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size && cached.ino === info.ino) return false;
    const from = cached && cached.ino === info.ino && cached.state ? cached.state : undefined;
    let parsed = null;
    try {
      parsed = await parseSessionFile(file, { mtime: info.mtime, size: info.size, ...(from ? { from } : {}) });
    } catch {
      // Unreadable file: listed as nothing until it changes.
    }
    this.#files.set(key, { file, mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, session: parsed?.session ?? null, state: parsed?.state ?? null });
    return true;
  }

  #rebuild(): void {
    const byFile = new Map<string, string>();
    for (const [key, entry] of this.#files) if (entry.session) byFile.set(key, entry.session.id);
    const byId = new Map<string, IndexedSession>();
    for (const entry of this.#files.values()) {
      const s = entry.session;
      if (!s) continue;
      const place = this.#places.of(path.dirname(s.file));
      const cwd = hostPath(s.cwd);
      const kind = isNoFolder(this.#noFolder, cwd) ? 'nofolder' : 'project';
      const tree = place.worktrees.of(cwd);
      byId.set(s.id, {
        ...s,
        cwd,
        kind,
        project: tree?.project ?? cwd,
        worktree: tree && { root: tree.root, branch: tree.branch },
        sandbox: place.sandbox !== null,
        parentId: s.parentFile ? (byFile.get(pathKey(hostPath(s.parentFile))) ?? null) : null,
      });
    }
    this.#byId = byId;
    this.#sorted = null;
    for (const [id, value] of this.#text) {
      if (!byId.has(id)) {
        this.#textSize -= value.text.length + value.lower.length;
        this.#text.delete(id);
      }
    }
  }
}
