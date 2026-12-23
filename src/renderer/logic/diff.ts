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

export function foldContext(lines: DiffLine[], context = 3): DiffLine[] {
  const keep = new Array<boolean>(lines.length).fill(false);
  lines.forEach((line, i) => {
    if (line.kind === 'ctx') return;
    for (let k = Math.max(0, i - context); k <= Math.min(lines.length - 1, i + context); k++) keep[k] = true;
  });
  const out: DiffLine[] = [];
  let skipped = false;
  lines.forEach((line, i) => {
    if (keep[i]) {
      if (skipped) out.push({ kind: 'hunk', text: '…' });
      skipped = false;
      out.push(line);
    } else skipped = true;
  });
  if (skipped && out.length > 0) out.push({ kind: 'hunk', text: '…' });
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
