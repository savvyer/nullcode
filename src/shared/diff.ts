/** One rendered diff line. `hunk` lines separate regions (`@@ ... @@` or skipped context). */
export interface DiffLine { kind: 'add' | 'del' | 'ctx' | 'hunk'; text: string }

export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let inHunk = false;
  for (const line of patch.replace(/\n$/, '').split('\n')) {
    // Inside a hunk `--- x` is the deleted line `-- x`.
    if ((!inHunk && /^(---|\+\+\+) /.test(line)) || line.startsWith('\\ ')) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      out.push({ kind: 'hunk', text: line });
    }
    else if (line.startsWith('+')) out.push({ kind: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ kind: 'del', text: line.slice(1) });
    else out.push({ kind: 'ctx', text: line.startsWith(' ') ? line.slice(1) : line });
  }
  return out;
}

/** Above this many cells the LCS table is skipped and the diff shows all old then all new lines. */
const MAX_CELLS = 4_000_000;

/** `before` is null when the file did not exist; `after` is null when it was deleted. */
export function lineDiff(before: string | null, after: string | null): DiffLine[] {
  const split = (t: string | null) => (t === null || t === '' ? [] : t.replace(/\n$/, '').split('\n'));
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const out: DiffLine[] = a.slice(0, start).map((text) => ({ kind: 'ctx', text }));
  const n = midA.length;
  const m = midB.length;
  if (n * m > MAX_CELLS) {
    for (const text of midA) out.push({ kind: 'del', text });
    for (const text of midB) out.push({ kind: 'add', text });
  } else {
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = midA[i] === midB[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        out.push({ kind: 'ctx', text: midA[i]! });
        i++;
        j++;
      } else if (i < n && (j >= m || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
        out.push({ kind: 'del', text: midA[i++]! });
      } else {
        out.push({ kind: 'add', text: midB[j++]! });
      }
    }
  }
  for (const text of a.slice(endA)) out.push({ kind: 'ctx', text });
  return out;
}

/** The hunks of a whole-file diff as one list, with `…` for the lines left out. */
export function foldContext(lines: DiffLine[], context = 3): DiffLine[] {
  const gap: DiffLine = { kind: 'hunk', text: '…' };
  const hunks = toHunks(lines, context);
  const out = hunks.flatMap((h, i) => [...(i > 0 || h.lines[0] !== lines[0] ? [gap] : []), ...h.lines]);
  if (hunks.length > 0 && hunks.at(-1)!.lines.at(-1) !== lines.at(-1)) out.push(gap);
  return out;
}

export function diffStats(lines: DiffLine[]): { add: number; del: number } {
  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.kind === 'add') add++;
    else if (l.kind === 'del') del++;
  }
  return { add, del };
}

/** Changed lines with their context, and where they start (1-based) in the old and the new file. */
export interface Hunk {
  oldStart: number;
  newStart: number;
  /** The function or section git found around it. */
  section: string;
  lines: DiffLine[];
}

/** Cuts a whole-file diff into hunks. */
export function toHunks(lines: DiffLine[], context = 3): Hunk[] {
  const out: Hunk[] = [];
  let hunk: Hunk | null = null;
  let oldLine = 1;
  let newLine = 1;
  /** Unchanged lines since the last change. */
  let quiet: DiffLine[] = [];
  for (const line of lines) {
    if (line.kind === 'ctx') quiet.push(line);
    else {
      if (hunk && quiet.length <= 2 * context) hunk.lines.push(...quiet);
      else {
        hunk?.lines.push(...quiet.slice(0, context));
        const lead = quiet.slice(-context);
        hunk = { oldStart: oldLine - lead.length, newStart: newLine - lead.length, section: '', lines: lead };
        out.push(hunk);
      }
      hunk.lines.push(line);
      quiet = [];
    }
    if (line.kind !== 'add') oldLine++;
    if (line.kind !== 'del') newLine++;
  }
  hunk?.lines.push(...quiet.slice(0, context));
  return out;
}

export interface NumberedLine extends DiffLine {
  /** Line number in the new file, or in the old one for a deleted line. */
  no: number;
  /** Of an unchanged line: its number in the old file. */
  old: number | null;
  /** The words of a changed line that its counterpart does not have, in order. */
  marks: Array<[from: number, to: number]>;
}

/** A run of deleted lines followed by as many added ones is read as those lines edited. */
export function numberLines(hunk: Hunk): NumberedLine[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  const out = hunk.lines.map((line): NumberedLine => {
    const no = line.kind === 'del' ? oldLine : newLine;
    const old = line.kind === 'ctx' ? oldLine : null;
    if (line.kind !== 'add') oldLine++;
    if (line.kind !== 'del') newLine++;
    return { ...line, no, old, marks: [] };
  });
  for (let i = 0; i < out.length;) {
    let mid = i;
    while (out[mid]?.kind === 'del') mid++;
    let end = mid;
    while (out[end]?.kind === 'add') end++;
    if (mid > i && end - mid === mid - i) for (let k = i; k < mid; k++) markChange(out[k]!, out[k + mid - i]!);
    i = Math.max(end, i + 1);
  }
  return out;
}

/** Words above this count make the table of two lines large, and their marks noise. */
const MAX_WORDS = 300;

function markChange(a: NumberedLine, b: NumberedLine): void {
  const split = (l: NumberedLine): string[] => l.text.match(/[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}_$\s]/gu) ?? [];
  const x = split(a);
  const y = split(b);
  if (x.length > MAX_WORDS || y.length > MAX_WORDS) return;
  const width = y.length + 1;
  const table = new Uint16Array((x.length + 1) * width);
  for (let i = x.length - 1; i >= 0; i--) {
    for (let j = y.length - 1; j >= 0; j--) table[i * width + j] = x[i] === y[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
  }
  const same: string[] = [];
  let i = 0;
  let j = 0;
  let atA = 0;
  let atB = 0;
  const mark = (marks: NumberedLine['marks'], from: number, to: number) => {
    const last = marks.at(-1);
    if (last?.[1] === from) last[1] = to;
    else marks.push([from, to]);
  };
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      same.push(x[i]!);
      atA += x[i++]!.length;
      atB += y[j++]!.length;
    } else if (i < x.length && (j >= y.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) mark(a.marks, atA, (atA += x[i++]!.length));
    else mark(b.marks, atB, (atB += y[j++]!.length));
  }
  // Nothing in common: another line, not an edit of one.
  if (same.every((word) => !word.trim())) a.marks.length = b.marks.length = 0;
}

/** Lines shown around a hunk beyond its own context. */
export interface Extra { above: number; below: number }

/** A hunk with more of the lines around it, taken from the new file; never over its neighbours. */
export function widen(hunk: Hunk, extra: Extra, text: readonly string[], room: { from: number; to: number }): Hunk {
  const end = hunk.newStart + hunk.lines.filter((l) => l.kind !== 'del').length;
  const above = Math.max(0, Math.min(extra.above, hunk.newStart - room.from));
  const below = Math.max(0, Math.min(extra.below, room.to - end));
  const ctx = (from: number, n: number) => text.slice(from - 1, from - 1 + n).map((line): DiffLine => ({ kind: 'ctx', text: line }));
  return { ...hunk, oldStart: hunk.oldStart - above, newStart: hunk.newStart - above, lines: [...ctx(hunk.newStart - above, above), ...hunk.lines, ...ctx(end, below)] };
}
