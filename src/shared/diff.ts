/** One rendered diff line. `hunk` lines separate regions (`@@ ... @@` or skipped context). */
export interface DiffLine { kind: 'add' | 'del' | 'ctx' | 'hunk'; text: string; /** The last line of a file that does not end with a newline. */ noEol?: true }

export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let inHunk = false;
  for (const line of patch.replace(/\n$/, '').split('\n')) {
    // Inside a hunk `--- x` is the deleted line `-- x`.
    if (!inHunk && /^(---|\+\+\+) /.test(line)) continue;
    // `\ No newline at end of file` is about the line before it.
    if (line.startsWith('\\ ')) {
      const last = out.at(-1);
      if (last) last.noEol = true;
      continue;
    }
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

/** The steps that turn one list into another, keeping as many items as there are in common (the longest common subsequence). */
function align(a: readonly string[], b: readonly string[]): Array<'ctx' | 'del' | 'add'> {
  const width = b.length + 1;
  const table = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) table[i * width + j] = a[i] === b[j] ? table[(i + 1) * width + j + 1]! + 1 : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
  }
  const steps: Array<'ctx' | 'del' | 'add'> = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      steps.push('ctx');
      i++;
      j++;
    } else if (i < a.length && (j >= b.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
      steps.push('del');
      i++;
    } else {
      steps.push('add');
      j++;
    }
  }
  return steps;
}

/** Above this many cells the table is skipped and the diff shows all old then all new lines. */
const MAX_CELLS = 4_000_000;

/**
 * `before` is null when the file did not exist; `after` is null when it was deleted.
 * @param whole The texts are whole files, not pieces of one: a missing last newline is a difference.
 */
export function lineDiff(before: string | null, after: string | null, whole = false): DiffLine[] {
  const split = (t: string | null) => {
    const lines = t === null || t === '' ? [] : t.replace(/\n$/, '').split('\n');
    // Marked by a newline, which no line has: so it differs from the same line with its newline.
    if (whole && lines.length > 0 && !t!.endsWith('\n')) lines.push(`${lines.pop()}\n`);
    return lines;
  };
  const lineOf = (kind: DiffLine['kind'], line: string): DiffLine => (line.endsWith('\n') ? { kind, text: line.slice(0, -1), noEol: true } : { kind, text: line });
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
  const out: DiffLine[] = a.slice(0, start).map((line) => lineOf('ctx', line));
  if (midA.length * midB.length > MAX_CELLS) {
    for (const line of midA) out.push(lineOf('del', line));
    for (const line of midB) out.push(lineOf('add', line));
  } else {
    let i = 0;
    let j = 0;
    for (const kind of align(midA, midB)) {
      out.push(lineOf(kind, kind === 'add' ? midB[j]! : midA[i]!));
      if (kind !== 'add') i++;
      if (kind !== 'del') j++;
    }
  }
  for (const line of a.slice(endA)) out.push(lineOf('ctx', line));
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

/** The line after the hunk in the new file. */
export const endOf = (h: Hunk): number => h.newStart + h.lines.filter((l) => l.kind !== 'del').length;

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
  /** The words of a changed line that its counterpart does not have, in order. */
  marks: Array<[from: number, to: number]>;
}

/** The lines of a hunk with their numbers, without marks. */
export function placeLines(hunk: Hunk): NumberedLine[] {
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;
  return hunk.lines.map((line): NumberedLine => {
    const no = line.kind === 'del' ? oldLine : newLine;
    if (line.kind !== 'add') oldLine++;
    if (line.kind !== 'del') newLine++;
    return { ...line, no, marks: [] };
  });
}

/** `placeLines` with the changed words marked: a run of deleted lines followed by as many added ones is read as those lines edited. */
export function numberLines(hunk: Hunk): NumberedLine[] {
  const out = placeLines(hunk);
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
  let i = 0;
  let j = 0;
  let atA = 0;
  let atB = 0;
  let same = false;
  const mark = (marks: NumberedLine['marks'], from: number, to: number) => {
    const last = marks.at(-1);
    if (last?.[1] === from) last[1] = to;
    else marks.push([from, to]);
  };
  for (const step of align(x, y)) {
    if (step === 'ctx') {
      same ||= x[i]!.trim() !== '';
      atA += x[i++]!.length;
      atB += y[j++]!.length;
    } else if (step === 'del') mark(a.marks, atA, (atA += x[i++]!.length));
    else mark(b.marks, atB, (atB += y[j++]!.length));
  }
  // Nothing in common: another line, not an edit of one.
  if (!same) a.marks.length = b.marks.length = 0;
}
