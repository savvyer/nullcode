import type { FileEntry } from './api.ts';

export function splitQuery(query: string): { dir: string; rest: string } {
  const i = query.lastIndexOf('/');
  return i < 0 ? { dir: '', rest: query } : { dir: query.slice(0, i + 1), rest: query.slice(i + 1) };
}

/** For comparing: file names on macOS often hold decomposed characters (NFD), typed text composed ones. */
const fold = (text: string): string => text.normalize('NFC').toLowerCase();

/** Whether lowercase `q` is a subsequence of lowercase `text`. */
function subsequence(text: string, q: string): boolean {
  let i = 0;
  for (const char of text) if (char === q[i]) i++;
  return i >= q.length;
}

export function fuzzyMatch(text: string, query: string): boolean {
  return subsequence(fold(text), fold(query));
}

export function lastSegment(p: string): string {
  return p.replace(/\/$/, '').split('/').pop() ?? p;
}

/**
 * Match class of a folded path for a folded query (lower is better); 2, a basename
 * subsequence, is what fd's fuzzy pattern finds.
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

export interface RankedCandidate extends FileEntry {
  mtimeMs?: number;
}

export function rankEntries(entries: readonly RankedCandidate[], query: string, limit: number): FileEntry[] {
  const q = fold(query.trim());
  const scored: Array<{ entry: RankedCandidate; cls: number; depth: number }> = [];
  for (const entry of entries) {
    const cls = matchClass(fold(entry.path), q);
    if (cls === null) continue;
    scored.push({ entry, cls, depth: entry.path.replace(/\/$/, '').split('/').length });
  }
  scored.sort((a, b) => a.cls - b.cls || a.depth - b.depth || (b.entry.mtimeMs ?? 0) - (a.entry.mtimeMs ?? 0) || a.entry.path.length - b.entry.path.length || (a.entry.path < b.entry.path ? -1 : 1));
  return scored.slice(0, limit).map(({ entry }) => ({ path: entry.path, dir: entry.dir }));
}
