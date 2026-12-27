import { fuzzyMatch, lastSegment, splitQuery } from '../../shared/fuzzy.ts';

export interface CaretToken { token: string; start: number }

/** @param picked Paths taken from the "@" list: a folder among them may have spaces and still be browsed further. */
export function tokenAt(value: string, caret: number, picked: Iterable<string> = []): CaretToken | null {
  const head = value.slice(0, caret);
  for (const folder of picked) {
    const start = folder.endsWith('/') ? head.lastIndexOf(`@${folder}`) : -1;
    if (start >= 0 && !/\S$/.test(head.slice(0, start)) && !/\s/.test(head.slice(start + 1 + folder.length))) return { token: head.slice(start), start };
  }
  const m = /(^|\s)(\S+)$/.exec(head);
  if (!m) return null;
  const token = m[2]!;
  return { token, start: caret - token.length };
}

export interface Trigger { prefix: string }

export function matchTrigger<T extends Trigger>(tok: CaretToken, triggers: T[]): { trigger: T; query: string } | null {
  for (const trigger of triggers) {
    if (!tok.token.startsWith(trigger.prefix)) continue;
    return { trigger, query: tok.token.slice(trigger.prefix.length) };
  }
  return null;
}

/** Folder part of an "@" path: `src/a.ts` → `src/`, `src/` → ``, `a.ts` → ``. */
export function parentOf(p: string): string {
  const t = p.replace(/\/$/, '');
  const i = t.lastIndexOf('/');
  return i < 0 ? '' : t.slice(0, i + 1);
}

/** Last segment of an "@" path, keeping the folder slash: `a.ts` or `src/`. */
export function baseName(p: string): string {
  return lastSegment(p) + (p.endsWith('/') ? '/' : '');
}

/**
 * Entries shown for an "@" query, in the order `files.list` ranked them: inside a folder its
 * direct children whose name matches the filter; without a folder, top-level entries when the
 * filter is empty, else every match.
 */
export function visibleEntries<E extends { path: string }>(entries: E[], query: string, limit: number): E[] {
  const { dir, rest } = splitQuery(query);
  if (dir) return entries.filter((e) => parentOf(e.path) === dir && fuzzyMatch(baseName(e.path), rest)).slice(0, limit);
  if (!rest) return entries.filter((e) => parentOf(e.path) === '').slice(0, limit);
  return entries.slice(0, limit);
}

function findMentions(text: string, picked: Iterable<string>): Array<{ start: number; path: string }> {
  const out: Array<{ start: number; path: string }> = [];
  // Looked up as they are, the longest first: a path may have spaces and start with another one.
  const paths = [...picked].sort((a, b) => b.length - a.length);
  let end = 0;
  for (const m of text.matchAll(/(?<!\S)@/g)) {
    // Inside the path just found, which may hold " @" itself.
    if (m.index < end) continue;
    const rest = text.slice(m.index + 1);
    const hit = paths.find((p) => rest.startsWith(p) && /^[.,;:!?)]*(?!\S)/.test(rest.slice(p.length)));
    if (!hit) continue;
    out.push({ start: m.index, path: hit });
    end = m.index + 1 + hit.length;
  }
  return out;
}

/** The "@" mentions in a prompt that refer to entries the user picked from the list. */
export function mentionedPaths(text: string, picked: ReadonlySet<string>): string[] {
  return [...new Set(findMentions(text, picked).map((m) => m.path))];
}

/**
 * The prompt as the model gets it: pi's file tools take a path as written, so a copied "@" would name another file.
 * @param mentions What `mentionedPaths` found in the text.
 */
export function withPlainMentions(text: string, mentions: string[]): string {
  let out = '';
  let end = 0;
  for (const { start, path } of findMentions(text, mentions)) {
    // A path with spaces is quoted, as pi's own editor does.
    out += text.slice(end, start) + (/\s/.test(path) ? `"${path}"` : path);
    end = start + 1 + path.length;
  }
  return out + text.slice(end);
}

/** `{ name: '/compact', args: 'focus on tests' }`, or null when the text is not a command. */
export function slashCommand(text: string): { name: string; args: string } | null {
  const m = /^(\/[^\s/][^\s]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!, args: (m[2] ?? '').trim() } : null;
}
