/** A small repository for the Changes panel: each file as it is in the last commit, in the index and on disk. */
import type { Branch, ChangeRefs, ChangeSet, Commit, FileChange } from '../../shared/changes.ts';
import type { CheckpointInfo } from '../../shared/checkpoints.ts';
import { diffStats, lineDiff, toHunks } from '../../shared/diff.ts';

type Text = string | null;
/** `base`: on the main branch, when it differs from the last commit. */
interface MockFile { base?: Text; head: Text; disk: Text; note?: FileChange['note']; oldPath?: string }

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
  'src/store.js': { head: STORE, disk: STORE_NEW },
  'src/components/settings/panels/NotificationPreferences.js': { head: 'export const defaults = { sound: true };\n', disk: 'export const defaults = { sound: false, badge: true };\n' },
  'src/legacy.js': { head: "module.exports = require('./store.js');\n", disk: null },
  'test/fixtures/words.txt': { head: numbered(600, (i) => `word ${i}`), disk: numbered(600, (i) => `слово ${i}`) },
  'logo.png': { head: 'a', disk: 'b', note: 'binary' },
  'docs/usage.md': { head: '# Usage\n', disk: '# Usage\n', oldPath: 'USAGE.md' },
  'docs/ideas.md': { head: null, disk: '# Ideas\n\n- Tags\n- Search `like this`\n' },
  'package.json': { base: '{\n  "name": "notes",\n  "type": "module"\n}\n', head: '{\n  "name": "notes",\n  "version": "1.1.0",\n  "type": "module"\n}\n', disk: '{\n  "name": "notes",\n  "version": "1.1.0",\n  "type": "module"\n}\n' },
} satisfies Record<string, MockFile>));

function change(root: string, path: string, before: Text, after: Text, rest: Partial<FileChange>): FileChange {
  const hunks = rest.note ? [] : toHunks(lineDiff(before, after));
  return {
    id: path, path, file: `${root}/${path}`, oldPath: null, status: before === null ? 'added' : after === null ? 'deleted' : 'modified',
    ...diffStats(hunks.flatMap((h) => h.lines)), hunks, note: null, checkpoint: null, ...rest,
  };
}

const branch = (ref: string): Branch => ({ ref, name: ref.replace(/^refs\/(heads|remotes)\//, '') });
const MAIN = branch('refs/heads/main');
const commits: Commit[] = [
  ['Bump the version to 1.1.0 and describe the release in the changelog, the README and on the site', true], ['Move USAGE.md into docs', true], ['Write notes atomically', false], ['First version', false],
].map(([subject, own], i) => ({ sha: `${i + 1}a654fa3`.repeat(5), subject: subject as string, own: own as boolean }));

export const mockRefs = (): ChangeRefs => ({
  branches: ['heads/main', 'heads/feat/tags', 'heads/chore/cross-platform-rules-for-every-target', ...Array.from({ length: 20 }, (_, i) => `heads/feature/idea-${i + 1}`), 'remotes/origin/main', 'remotes/origin/feat/search'].map((n) => branch(`refs/${n}`)),
  base: MAIN, commits,
});

export function mockGitChanges(root: string, scope: 'branch' | 'uncommitted' | 'commit', ref?: string): ChangeSet {
  const commit = scope === 'commit' ? commits.find((c) => c.sha === ref) ?? null : null;
  const list = [...files].flatMap(([path, f]): FileChange[] => {
    const base = f.base === undefined ? f.head : f.base;
    const [from, to] = scope === 'branch' ? [base, f.disk] : scope === 'uncommitted' ? [f.head, f.disk] : [base, f.head];
    const moved = f.oldPath !== undefined && scope !== 'uncommitted';
    return from === to && !moved ? [] : [change(root, path, from, to, { note: f.note ?? null, ...(moved ? { status: 'renamed' as const, oldPath: f.oldPath! } : {}) })];
  });
  return { available: true, base: scope === 'branch' ? (ref ? branch(ref) : MAIN) : null, commit, files: list.sort((a, b) => a.path.localeCompare(b.path)), omitted: 0 };
}

export const mockText = (id: string): Text => files.get(id)?.disk ?? null;

/** @param written What the recorded calls wrote, by path. */
export function mockSessionChanges(root: string, checkpoints: CheckpointInfo[], before: (id: string) => Text, written: (cp: CheckpointInfo, old: Text) => Text): ChangeSet {
  const list = checkpoints.filter((c) => !c.reverted).map((c) => {
    const old = c.existed ? before(c.id) : null;
    return change(root, c.relPath, old, written(c, old), { id: c.path, checkpoint: c.id });
  });
  return { available: true, base: null, commit: null, files: list, omitted: 0 };
}
