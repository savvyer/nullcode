import { fuzzyMatch, lastSegment, splitQuery } from '../../shared/fuzzy.ts';

export interface CaretToken { token: string; start: number }

export function tokenAt(value: string, caret: number): CaretToken | null {
  const m = /(^|\s)(\S+)$/.exec(value.slice(0, caret));
  if (!m) return null;
  const token = m[2]!;
  return { token, start: caret - token.length };
}

export interface Trigger { prefix: string; atStart?: boolean }

export function matchTrigger<T extends Trigger>(tok: CaretToken, triggers: T[]): { trigger: T; query: string } | null {
  for (const trigger of triggers) {
    if (!tok.token.startsWith(trigger.prefix)) continue;
    if (trigger.atStart && tok.start !== 0) continue;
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

/** The "@" mentions in a prompt that refer to entries the user picked from the list. */
export function mentionedPaths(text: string, picked: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(^|\s)@(\S+)/g)) {
    const raw = m[2]!;
    const trimmed = raw.replace(/[.,;:!?)]+$/, '');
    const hit = picked.has(raw) ? raw : picked.has(trimmed) ? trimmed : null;
    if (hit && !out.includes(hit)) out.push(hit);
  }
  return out;
}

/** `{ name: '/compact', args: 'focus on tests' }`, or null when the text is not a command. */
export function slashCommand(text: string): { name: string; args: string } | null {
  const m = /^(\/[^\s/][^\s]*)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!, args: (m[2] ?? '').trim() } : null;
}
