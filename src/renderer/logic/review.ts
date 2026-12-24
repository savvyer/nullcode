import type { Branch, ChangeSet, FileChange } from '../../shared/changes.ts';
import { numberLines, widen, type Extra, type Hunk, type NumberedLine } from '../../shared/diff.ts';
import type { Result } from '../../shared/errors.ts';

/** `branch` without a `base`: the default one. */
export type ChangeTarget = { scope: 'branch'; base: Branch | null } | { scope: 'uncommitted' } | { scope: 'commit'; sha: string } | { scope: 'session' };

export const refOf = (t: ChangeTarget): string | undefined => (t.scope === 'commit' ? t.sha : t.scope === 'branch' ? t.base?.ref : undefined);

/** An answer to `changes.list`. `git` is false when the agent's edits stand in, as the folder is in no repository. */
export interface ShownChanges { target: ChangeTarget; git: boolean; result: Result<ChangeSet> }

export type LineRef = Pick<NumberedLine, 'kind' | 'no' | 'text'>;

/** A comment on a line of a diff, or on the whole file, waiting to be sent to the agent. */
export interface ReviewComment {
  id: number;
  /** `FileChange.path`: how the agent knows the file. */
  path: string;
  line: LineRef | null;
  text: string;
  /** The commit whose diff it was made on; null for the files as they are. */
  commit: string | null;
}

/** Whether a comment made on `at` belongs to this line of the diff shown now. */
export function isSameLine(at: LineRef | null, line: LineRef): boolean {
  return at !== null && at.kind === line.kind && at.no === line.no && at.text === line.text;
}

/** Whether what a comment is on is in the shown files, of `commit` or as they are. */
export function isInDiff(files: readonly FileChange[], commit: string | null, at: Pick<ReviewComment, 'path' | 'line' | 'commit'>): boolean {
  return at.commit === commit && files.some((f) => f.path === at.path && (!at.line || f.hunks.some((h) => numberLines(h).some((l) => isSameLine(at.line, l)))));
}

/** The next answer with the objects of the last one for what did not change, so that only the rest is drawn anew. */
export function reconcile(last: ShownChanges | null, next: ShownChanges): ShownChanges {
  if (!last || JSON.stringify(last.target) !== JSON.stringify(next.target) || last.git !== next.git || !last.result.ok || !next.result.ok) return next;
  const known = new Map(last.result.value.files.map((f) => [f.id, f]));
  const same = (a: FileChange, b: FileChange) => a.add === b.add && a.del === b.del && a.hunks.length === b.hunks.length && JSON.stringify(a) === JSON.stringify(b);
  const files = next.result.value.files.map((f) => {
    const old = known.get(f.id);
    return old && same(old, f) ? old : f;
  });
  const { value } = last.result;
  const { available, base, omitted } = next.result.value;
  if (value.available === available && value.base?.ref === base?.ref && value.commit?.sha === next.result.value.commit?.sha && value.omitted === omitted && value.files.length === files.length && files.every((f, i) => f === value.files[i])) return last;
  return { ...next, result: { ok: true, value: { ...next.result.value, files } } };
}

/** The message that carries the comments, file by file in the order of the lines; the chat shows it as plain text. */
export function reviewMessage(title: string, comments: readonly ReviewComment[]): string {
  const sorted = [...comments].sort((a, b) => a.path.localeCompare(b.path) || (a.line?.no ?? 0) - (b.line?.no ?? 0) || a.id - b.id);
  return [title, ...sorted.map((c) => {
    const where = c.line ? `${c.path}:${c.line.no}${c.line.kind === 'del' ? ' (deleted line)' : ''}` : c.path;
    const at = c.commit ? ` @ ${c.commit.slice(0, 7)}` : '';
    return `${where}${at}\n${c.line ? `> ${c.line.text}\n` : ''}${c.text}`;
  })].join('\n\n');
}

/** Lines shown without asking: of one file, and of all files together. */
const OPEN_FILE_LINES = 400;
const OPEN_TOTAL_LINES = 2000;

/**
 * The files whose diffs are open unless the user closed them: the rest would make the list slow and long.
 * @param kept Those open so far: a diff that grows while it is read stays open.
 */
export function openAtFirst(files: readonly FileChange[], kept: ReadonlySet<string> = new Set()): Set<string> {
  const open = new Set<string>();
  let total = 0;
  for (const f of files) {
    const lines = f.hunks.reduce((n, h) => n + h.lines.length, 0);
    if (!kept.has(f.id) && (lines > OPEN_FILE_LINES || total + lines > OPEN_TOTAL_LINES)) continue;
    total += lines;
    open.add(f.id);
  }
  return open;
}

/** The hunks with the lines the user asked for around them (`extra`, by index) from the file's new text. */
export function widened(hunks: readonly Hunk[], extra: ReadonlyMap<number, Extra>, text: readonly string[]): Hunk[] {
  const end = (h: Hunk) => h.newStart + h.lines.filter((l) => l.kind !== 'del').length;
  const out: Hunk[] = [];
  hunks.forEach((h, i) => {
    const before = out.at(-1);
    const after = hunks[i + 1];
    out.push(widen(h, extra.get(i) ?? { above: 0, below: 0 }, text, { from: before ? end(before) : 1, to: after ? after.newStart : text.length + 1 }));
  });
  return out;
}

/** Whether the text is the one the hunks were made from: the file may have changed since. */
export function fits(hunks: readonly Hunk[], text: readonly string[]): boolean {
  return hunks.every((h) => numberLines(h).every((l) => l.kind === 'del' || text[l.no - 1] === l.text));
}
