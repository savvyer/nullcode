/**
 * Matching and ranking of "@" completions, shared by the main process (which lists and ranks
 * files with fd) and the renderer (which filters the list while the user types). Pure.
 */
import type { FileEntry } from './api.ts';

/**
 * Splits an "@" query into the folder being browsed and the filter typed after it.
 * @param query Text after "@".
 * @returns `{ dir: 'src/', rest: 'ma' }` for `src/ma`.
 */
export function splitQuery(query: string): { dir: string; rest: string } {
  const i = query.lastIndexOf('/');
  return i < 0 ? { dir: '', rest: query } : { dir: query.slice(0, i + 1), rest: query.slice(i + 1) };
}

/** Whether lowercase `q` is a subsequence of lowercase `text`. */
function subsequence(text: string, q: string): boolean {
  let i = 0;
  for (const char of text) if (char === q[i]) i++;
  return i >= q.length;
}

/**
 * Whether `query` is a case-insensitive subsequence of `text`.
 * @param text Candidate.
 * @param query Filter text.
 */
export function fuzzyMatch(text: string, query: string): boolean {
  return subsequence(text.toLowerCase(), query.toLowerCase());
}

/**
 * Last segment of a `/`-separated path without a trailing slash.
 * @param p Relative path.
 * @returns `a.ts` for `src/a.ts`, `src` for `src/`.
 */
export function lastSegment(p: string): string {
  return p.replace(/\/$/, '').split('/').pop() ?? p;
}

/**
 * Match class of a lowercase path for a lowercase query (lower is better): 0 basename prefix,
 * 1 basename substring, 2 basename subsequence (what fd's fuzzy pattern finds), 3 path substring
 * or subsequence, or null for no match. The empty query matches everything with class 0.
 */
function matchClass(p: string, q: string): number | null {
  if (!q) return 0;
  const base = lastSegment(p);
  if (base.startsWith(q)) return 0;
  if (base.includes(q)) return 1;
  if (subsequence(base, q)) return 2;
  if (p.includes(q) || subsequence(p, q)) return 3;
  return null;
}

/** An "@" candidate with what ranking needs besides its path. */
export interface RankedCandidate extends FileEntry {
  /** Modification time in ms (0 when unknown). */
  mtimeMs?: number;
}

/**
 * Ranks "@" entries: match quality first, then shallow paths, then recently changed ones, then
 * shorter and alphabetical paths.
 * @param entries Candidates (with `mtimeMs` where known).
 * @param query Filter text (case-insensitive); empty keeps every entry.
 * @param limit Maximum results.
 * @returns The best entries without `mtimeMs`.
 */
export function rankEntries(entries: readonly RankedCandidate[], query: string, limit: number): FileEntry[] {
  const q = query.trim().toLowerCase();
  const scored: Array<{ entry: RankedCandidate; cls: number; depth: number }> = [];
  for (const entry of entries) {
    const cls = matchClass(entry.path.toLowerCase(), q);
    if (cls === null) continue;
    scored.push({ entry, cls, depth: entry.path.replace(/\/$/, '').split('/').length });
  }
  scored.sort((a, b) => a.cls - b.cls || a.depth - b.depth || (b.entry.mtimeMs ?? 0) - (a.entry.mtimeMs ?? 0) || a.entry.path.length - b.entry.path.length || (a.entry.path < b.entry.path ? -1 : 1));
  return scored.slice(0, limit).map(({ entry }) => ({ path: entry.path, dir: entry.dir }));
}
