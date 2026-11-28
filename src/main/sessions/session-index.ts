/**
 * Index of pi session files under `<agent dir>/sessions/*\/*.jsonl` (pi has no RPC listing).
 * Each file keeps its parser state, so a file that grew is parsed only from where the last parse
 * ended (src/main/sessions/parse.ts) and an unchanged one (same mtime and size) not at all. The
 * watcher re-stats only the files it reports; `refresh()` without files rescans the directory.
 * Search text is not kept in the index: `search` loads it per file on demand into a bounded LRU
 * cache.
 */
import { realpathSync, watch, type FSWatcher } from 'node:fs';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { SearchHit } from '../../shared/api.ts';
import { Emitter } from '../../shared/emitter.ts';
import { errorMessage } from '../../shared/errors.ts';
import { isPathInside, pathKey } from '../fs-util.ts';
import { parseSessionFile, readSessionText, type ParsedSession, type SessionParseState } from './parse.ts';

/** A summary plus index bookkeeping. */
export interface IndexedSession extends ParsedSession {
  /** `chat` when the cwd is inside the folderless-chats dir. */
  kind: 'project' | 'chat';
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

/** Limits of the search text cache. */
export interface SearchLimits {
  /** Characters of text read per session (default 512 Ki). */
  perSession: number;
  /** Total characters kept across sessions, counting the lowercased copy (default 32 Mi). */
  total: number;
}

/** Session file index with change events. */
export class SessionIndex extends Emitter<{ changed: Record<string, never> }> {
  readonly #sessionsDir: string;
  readonly #chatsDir: string;
  readonly #limits: SearchLimits;
  #files = new Map<string, CacheEntry>();
  #byId = new Map<string, IndexedSession>();
  #sorted: IndexedSession[] | null = null;
  #text = new Map<string, { mtimeMs: number; text: string; lower: string }>();
  #textSize = 0;
  #watcher: FSWatcher | null = null;
  #timer: NodeJS.Timeout | null = null;
  /** Work for the running refresh: everything, or these files (by path key). */
  #pending: 'all' | Map<string, string> = new Map();
  #refreshing: Promise<boolean> | null = null;

  /**
   * @param sessionsDir `<agent dir>/sessions`.
   * @param chatsDir Parent dir of folderless chat folders.
   * @param limits Search cache limits.
   */
  constructor(sessionsDir: string, chatsDir: string, limits: Partial<SearchLimits> = {}) {
    super();
    this.#sessionsDir = sessionsDir;
    this.#chatsDir = chatsDir;
    this.#limits = { perSession: limits.perSession ?? 512 * 1024, total: limits.total ?? 32 * 1024 * 1024 };
  }

  /** All sessions, newest activity first (the array is shared until the index changes). */
  list(): readonly IndexedSession[] {
    this.#sorted ??= [...this.#byId.values()].sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return this.#sorted;
  }

  /**
   * @param id Session id.
   * @returns The session or undefined.
   */
  get(id: string): IndexedSession | undefined {
    return this.#byId.get(id);
  }

  /**
   * Re-reads session files. Calls during a refresh join it; their work runs before it resolves.
   * @param files Absolute session files to re-stat (new, grown or deleted); omitted rescans the whole directory.
   * @returns Whether anything changed (and `changed` was emitted).
   */
  refresh(files?: readonly string[]): Promise<boolean> {
    if (!files) this.#pending = 'all';
    else if (this.#pending !== 'all') {
      for (const file of files) if (file.endsWith('.jsonl') && isPathInside(this.#sessionsDir, file)) this.#pending.set(pathKey(file), path.resolve(file));
    }
    this.#refreshing ??= this.#drain().finally(() => {
      this.#refreshing = null;
    });
    return this.#refreshing;
  }

  /**
   * Watches the sessions dir (recursive) and re-stats the reported files 250 ms after the last change.
   */
  async watch(): Promise<void> {
    if (this.#watcher) return;
    await mkdir(this.#sessionsDir, { recursive: true });
    const changed = new Set<string>();
    let all = false;
    try {
      this.#watcher = watch(this.#sessionsDir, { recursive: true }, (_event, name) => {
        if (name && name.endsWith('.jsonl')) changed.add(path.join(this.#sessionsDir, name));
        else all = true;
        if (this.#timer) clearTimeout(this.#timer);
        this.#timer = setTimeout(() => {
          const files = all ? undefined : [...changed];
          changed.clear();
          all = false;
          void this.refresh(files);
        }, 250);
      });
      this.#watcher.on('error', (error) => console.error(`nullcode: session watcher failed: ${error.message}`));
    } catch (error) {
      // Recursive watch unsupported here: refreshes after turns still keep the list current.
      console.error(`nullcode: cannot watch sessions: ${errorMessage(error)}`);
    }
  }

  /** Stops watching. */
  close(): void {
    this.#watcher?.close();
    this.#watcher = null;
    if (this.#timer) clearTimeout(this.#timer);
  }

  /**
   * Searches titles, then message text.
   * @param query Case-insensitive substring.
   * @param limit Maximum hits.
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

  /**
   * Plain text of a session (user and assistant text) for "@chat" attachments, capped.
   * @param id Session id.
   * @param maxChars Cap.
   * @returns The text, or null when the session is unknown.
   */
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

  /** Rescans the directory: updates every listed file and forgets vanished ones. */
  async #scan(): Promise<boolean> {
    const seen = new Set<string>();
    let changed = false;
    let dirs: string[] = [];
    try {
      dirs = (await readdir(this.#sessionsDir, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => path.join(this.#sessionsDir, d.name));
    } catch {
      // No sessions dir yet: empty index.
    }
    const lists = await Promise.all(dirs.map(async (dir) => {
      try {
        return (await readdir(dir)).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(dir, name));
      } catch {
        // Removed during the scan.
        return [];
      }
    }));
    const files = lists.flat();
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

  /** Re-stats one file and parses what changed; a missing file is forgotten. */
  async #update(key: string, file: string): Promise<boolean> {
    const cached = this.#files.get(key);
    let info;
    try {
      info = await stat(file);
    } catch {
      // Deleted (or not created yet).
      return this.#files.delete(key);
    }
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
    // pi records the realpath of its cwd, so chats count as such under either spelling of chatsDir.
    let chatsReal = this.#chatsDir;
    try {
      chatsReal = realpathSync.native(this.#chatsDir);
    } catch {
      // No chats folder yet: no chat can live in it.
    }
    const isChat = (cwd: string) => isPathInside(this.#chatsDir, cwd) || isPathInside(chatsReal, cwd);
    for (const entry of this.#files.values()) {
      const s = entry.session;
      if (!s) continue;
      byId.set(s.id, {
        ...s,
        kind: isChat(s.cwd) ? 'chat' : 'project',
        parentId: s.parentFile ? (byFile.get(pathKey(s.parentFile)) ?? null) : null,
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
