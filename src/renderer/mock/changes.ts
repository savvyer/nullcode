/** A small repository for the Changes panel: each file as it is in the last commit, in the index and on disk. */
import type { ChangeAction, ChangeScope, ChangeSet, FileChange } from '../../shared/changes.ts';
import type { CheckpointInfo } from '../../shared/checkpoints.ts';
import { diffStats, lineDiff, toHunks, type Hunk } from '../../shared/diff.ts';

type Text = string | null;
interface MockFile { head: Text; index: Text; disk: Text; note?: FileChange['note']; /** Before it was moved in the index. */ oldPath?: string; conflict?: boolean }

const numbered = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';

const STORE = `import { readFile, writeFile } from 'node:fs/promises';

const FILE = 'notes.json';

export async function load() {
  try {
    return JSON.parse(await readFile(FILE, 'utf8'));
  } catch {
    return [];
  }
}

export async function save(notes) {
  await writeFile(FILE, JSON.stringify(notes));
}

export async function add(text) {
  const notes = await load();
  notes.push({ id: notes.length + 1, text });
  await save(notes);
  return notes.at(-1);
}

export async function remove(id) {
  const notes = await load();
  await save(notes.filter((n) => n.id !== id));
}
`;
const STORE_NEW = STORE
  .replace("const FILE = 'notes.json';", "const FILE = process.env.NOTES_FILE ?? 'notes.json';")
  .replace('  await writeFile(FILE, JSON.stringify(notes));', '  // A temporary file first: a crash in the middle of the write must not leave half of the notes, which load() would then silently read as none.\n  await writeFile(`${FILE}.tmp`, JSON.stringify(notes, null, 2));\n  await rename(`${FILE}.tmp`, FILE);')
  .replace('import { readFile, writeFile }', 'import { readFile, rename, writeFile }')
  .replace('  await save(notes.filter((n) => n.id !== id));', '  const left = notes.filter((n) => n.id !== id);\n  if (left.length === notes.length) return false;\n  await save(left);\n  return true;');

const files = new Map<string, MockFile>(Object.entries({
  'src/store.js': { head: STORE, index: STORE, disk: STORE_NEW },
  'src/components/settings/panels/NotificationPreferences.js': { head: 'export const defaults = { sound: true };\n', index: 'export const defaults = { sound: true };\n', disk: 'export const defaults = { sound: false, badge: true };\n' },
  'src/legacy.js': { head: "module.exports = require('./store.js');\n", index: "module.exports = require('./store.js');\n", disk: null },
  'test/fixtures/words.txt': { head: numbered(600, (i) => `word ${i}`), index: numbered(600, (i) => `word ${i}`), disk: numbered(600, (i) => `слово ${i}`) },
  'logo.png': { head: 'a', index: 'a', disk: 'b', note: 'binary' },
  'src/cli.js': { head: 'ours\n', index: 'theirs\n', disk: 'both\n', conflict: true },
  'docs/usage.md': { head: '# Usage\n', index: '# Usage\n', disk: '# Usage\n', oldPath: 'USAGE.md' },
  'docs/ideas.md': { head: null, index: null, disk: '# Ideas\n\n- Tags\n- Search `like this`\n' },
  'package.json': { head: '{\n  "name": "notes",\n  "type": "module"\n}\n', index: '{\n  "name": "notes",\n  "version": "1.1.0",\n  "type": "module"\n}\n', disk: '{\n  "name": "notes",\n  "version": "1.1.0",\n  "type": "module"\n}\n' },
} satisfies Record<string, MockFile>));

function change(root: string, path: string, before: Text, after: Text, rest: Partial<FileChange>): FileChange {
  const hunks = rest.note ? [] : toHunks(lineDiff(before, after)).map((h, i): Hunk => ({ ...h, id: rest.checkpoint === undefined ? `${path}#${i}` : null }));
  return {
    id: path, path, file: `${root}/${path}`, oldPath: null, status: before === null ? 'added' : after === null ? 'deleted' : 'modified', untracked: false,
    ...diffStats(hunks.flatMap((h) => h.lines)), hunks, note: null, checkpoint: null, ...rest,
  };
}

const SIDES = { unstaged: ['index', 'disk'], staged: ['head', 'index'], branch: ['head', 'disk'] } as const;

export function mockGitChanges(root: string, scope: Exclude<ChangeScope, 'turn' | 'session'>): ChangeSet {
  const [from, to] = SIDES[scope];
  const list = [...files].filter(([, f]) => f[from] !== f[to] || (f.oldPath !== undefined && from === 'head')).map(([path, f]) => change(root, path, f[from], f[to], {
    note: f.note ?? null, untracked: f.index === null && scope !== 'staged',
    ...(f.conflict && scope !== 'branch' ? { status: 'conflict' as const, hunks: [], add: 0, del: 0 } : {}),
    ...(f.oldPath !== undefined && from === 'head' ? { status: 'renamed' as const, oldPath: f.oldPath } : {}),
  }));
  return { available: true, base: scope === 'branch' ? 'main' : null, files: list.sort((a, b) => a.path.localeCompare(b.path)), omitted: 0 };
}

/** `text` with one hunk of a diff put in, or with `reverse` taken out. */
function applyHunk(text: string, hunk: Hunk, reverse: boolean): string {
  const lines = text.split('\n');
  const [gone, come] = reverse ? ['add', 'del'] : ['del', 'add'];
  const old = hunk.lines.filter((l) => l.kind !== come).length;
  lines.splice((reverse ? hunk.newStart : hunk.oldStart) - 1, old, ...hunk.lines.filter((l) => l.kind !== gone).map((l) => l.text));
  return lines.join('\n');
}

export function mockApply(action: ChangeAction, paths: string[], hunkId?: string): void {
  const [from, to] = action === 'unstage' ? SIDES.staged : SIDES.unstaged;
  for (const path of paths) {
    const f = files.get(path);
    if (!f) continue;
    const hunk = hunkId === undefined ? null : toHunks(lineDiff(f[from], f[to]))[Number(hunkId.split('#')[1])];
    if (action === 'stage') delete f.conflict;
    if (action === 'unstage' && !hunk) delete f.oldPath;
    if (action === 'stage') f.index = hunk ? applyHunk(f.index!, hunk, false) : f.disk;
    else if (action === 'unstage') f.index = hunk ? applyHunk(f.index!, hunk, true) : f.head;
    else f.disk = hunk ? applyHunk(f.disk!, hunk, true) : f.index;
  }
}

/** @param written What the recorded calls wrote, by path. */
export function mockSessionChanges(root: string, checkpoints: CheckpointInfo[], scope: 'turn' | 'session', before: (id: string) => Text, written: (cp: CheckpointInfo, old: Text) => Text): ChangeSet {
  const list = checkpoints.filter((c) => !c.reverted && (scope === 'session' || c.lastTurn !== false)).map((c) => {
    const old = c.existed ? before(c.id) : null;
    return change(root, c.relPath, old, written(c, old), { id: c.path, checkpoint: c.id });
  });
  return { available: true, base: null, files: list, omitted: 0 };
}
