import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { createHandlers, dispatch, toResult } from '../src/main/api.ts';
import { classifyFile, FILE_LIMITS, FileService, fuzzyPattern } from '../src/main/files.ts';
import { rankEntries } from '../src/shared/fuzzy.ts';
import { isBusyRename, isPathInside, samePath } from '../src/main/fs-util.ts';
import { absPath, AGENT_FIELDS, obj, oneOf, optional, sessionId, shellPath, str, validFields, variant } from '../src/main/validate.ts';
import { CLIPBOARD_MAX_CHARS } from '../src/shared/api.ts';
import { splitBlocks, typedText } from '../src/shared/attachment-blocks.ts';
import { AppFailure } from '../src/shared/errors.ts';
import { tempDir } from './helpers/temp.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const FD = path.join(ROOT, 'resources', 'bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'fd.exe' : 'fd');
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c50000000049454e44ae426082', 'hex');

const tmp = await tempDir('nullcode-files-');
let project = '';

before(async () => {
  project = path.join(tmp, 'proj');
  await mkdir(path.join(project, 'src', 'deep'), { recursive: true });
  await mkdir(path.join(project, 'build'), { recursive: true });
  await writeFile(path.join(project, '.gitignore'), 'build/\n*.log\n');
  await writeFile(path.join(project, 'src', 'parser.ts'), 'export const parse = 1;\n');
  await writeFile(path.join(project, 'src', 'deep', 'lexer.ts'), 'lex\n');
  await writeFile(path.join(project, 'build', 'out.js'), 'x');
  await writeFile(path.join(project, 'debug.log'), 'x');
  await writeFile(path.join(project, 'image.png'), PNG);
  await writeFile(path.join(project, 'blob.bin'), Buffer.from([1, 0, 2, 3]));
  await writeFile(path.join(tmp, 'secret.txt'), 'outside');
  await symlink(path.join(tmp, 'secret.txt'), path.join(project, 'link.txt'));
});

test('rankEntries: match quality, then shallow, then recently changed', () => {
  const entries = [{ path: 'a/xparser.ts', dir: false }, { path: 'src/parser.ts', dir: false }, { path: 'p/a/r/s/e/r', dir: false }, { path: 'parsers/', dir: true }, { path: 'other.ts', dir: false }];
  assert.deepEqual(rankEntries(entries, 'parser', 10).map((e) => e.path), ['parsers/', 'src/parser.ts', 'a/xparser.ts', 'p/a/r/s/e/r']);
  assert.equal(rankEntries(entries, '', 2).length, 2);
  const timed = [{ path: 'old.md', dir: false, mtimeMs: 1 }, { path: 'deep/new.md', dir: false, mtimeMs: 9 }, { path: 'new.md', dir: false, mtimeMs: 5 }, { path: 'docs/', dir: true, mtimeMs: 3 }];
  assert.deepEqual(rankEntries(timed, '', 10).map((e) => e.path), ['new.md', 'docs/', 'old.md', 'deep/new.md']);
  assert.deepEqual(rankEntries(timed, 'md', 10).map((e) => e.path), ['new.md', 'old.md', 'deep/new.md'], 'substring class, shallow first, newest first');
  assert.deepEqual(rankEntries(entries, 'PARSER', 1)[0], { path: 'parsers/', dir: true }, 'case-insensitive and without mtimeMs');
  assert.equal(fuzzyPattern('a.b(c'), 'a.*\\..*b.*\\(.*c');
  const decomposed = 'новый файл.txt'.normalize('NFD');
  for (const form of ['NFC', 'NFD'] as const) {
    assert.deepEqual(rankEntries([{ path: decomposed, dir: false }], 'новый'.normalize(form), 5), [{ path: decomposed, dir: false }], form);
    assert.match(decomposed, new RegExp(fuzzyPattern('новый'.normalize(form))), form);
  }
});

test('fd listing: top level by default, folder children, fuzzy search narrowed by fd, .gitignore honored', { skip: !existsSync(FD) && 'fd not fetched (node scripts/fetch-tools.mjs)' }, async () => {
  const files = new FileService(FD);
  const top = await files.list(project, '', 100);
  const paths = top.entries.map((e) => e.path);
  assert.equal(top.truncated, false);
  assert.ok(paths.includes('src/') && paths.includes('.gitignore'), paths.join(','));
  assert.ok(!paths.some((p) => p.includes('/') && !p.endsWith('/')), 'only top-level entries without a query');
  assert.ok(!paths.some((p) => p.startsWith('build')), 'ignored dir hidden');
  assert.ok(!paths.includes('debug.log'), 'ignored file hidden');
  assert.ok(top.entries.find((e) => e.path === 'src/')?.dir);
  assert.deepEqual((await files.list(project, 'src/', 10)).entries.map((e) => e.path).sort(), ['src/deep/', 'src/parser.ts']);
  assert.equal((await files.list(project, 'lexer', 5)).entries[0]?.path, 'src/deep/lexer.ts');
  assert.equal((await files.list(project, 'lxr', 5)).entries[0]?.path, 'src/deep/lexer.ts', 'subsequence match');
  assert.deepEqual((await files.list(project, 'src/pa', 5)).entries.map((e) => e.path), ['src/parser.ts']);
  assert.deepEqual((await files.list(project, 'out', 5)).entries, [], 'ignored files are not searched');
  assert.equal((await files.list(project, 'l', 20)).entries.some((e) => e.path === 'src/deep/lexer.ts'), true);
  assert.deepEqual((await files.list(project, 'lex', 5)).entries.map((e) => e.path), ['src/deep/lexer.ts'], 'a longer filter of a listing is filtered in memory');
  const outside = await toResult(() => files.list(project, '../', 5));
  assert.equal(!outside.ok && outside.error.code, 'outside-project');
});

test('fd listing: decomposed names, and links that stay in the project', { skip: !existsSync(FD) && 'fd not fetched (node scripts/fetch-tools.mjs)' }, async () => {
  const dir = path.join(tmp, 'links');
  await mkdir(path.join(dir, 'real'), { recursive: true });
  const decomposed = 'новый.txt'.normalize('NFD');
  await writeFile(path.join(dir, 'real', decomposed), 'x');
  await writeFile(path.join(dir, 'AGENTS.md'), 'x');
  await symlink(path.join(dir, 'AGENTS.md'), path.join(dir, 'CLAUDE.md'));
  await symlink(path.join(dir, 'real'), path.join(dir, 'linked'), 'junction');
  await symlink(path.join(tmp, 'secret.txt'), path.join(dir, 'outside.txt'));
  await symlink(path.join(dir, 'gone'), path.join(dir, 'broken'));
  const files = new FileService(FD);
  assert.deepEqual((await files.list(dir, 'новый'.normalize('NFC'), 5)).entries, [{ path: `real/${decomposed}`, dir: false }]);
  assert.deepEqual((await files.list(dir, '', 20)).entries.map((e) => [e.path, e.dir]).sort(), [['AGENTS.md', false], ['CLAUDE.md', false], ['linked/', true], ['real/', true]]);
  assert.deepEqual((await files.list(dir, 'linked/', 5)).entries.map((e) => e.path), [`linked/${decomposed}`]);
});

test('fd listing ranks a recently changed top-level file first and searches past the first candidates', { skip: !existsSync(FD) && 'fd not fetched (node scripts/fetch-tools.mjs)' }, async () => {
  const big = path.join(tmp, 'big');
  await mkdir(path.join(big, 'a'), { recursive: true });
  for (let i = 0; i < 1200; i++) await writeFile(path.join(big, 'a', `f${i}.txt`), '');
  await writeFile(path.join(big, 'zz-needle.md'), '');
  await writeFile(path.join(big, 'old.md'), '');
  const past = new Date(Date.now() - 86_400_000);
  await utimes(path.join(big, 'old.md'), past, past);
  await utimes(path.join(big, 'a'), past, past);
  const files = new FileService(FD);
  const top = (await files.list(big, '', 10)).entries.map((e) => e.path);
  assert.equal(top[0], 'zz-needle.md', top.join(','));
  assert.deepEqual(new Set(top), new Set(['zz-needle.md', 'old.md', 'a/']));
  assert.deepEqual((await files.list(big, 'needle', 5)).entries.map((e) => e.path), ['zz-needle.md']);
  assert.equal((await files.list(big, 'f1199', 5)).entries[0]?.path, 'a/f1199.txt');
});

test('a missing fd is a typed tool-missing failure', async () => {
  const result = await toResult(() => new FileService(null).list(project, '', 10));
  assert.equal(!result.ok && result.error.code, 'tool-missing');
});

test('attachments: images, text, binary rejection, inline format, project containment', async () => {
  assert.equal((await classifyFile(path.join(project, 'image.png'))).kind, 'image');
  await assert.rejects(classifyFile(path.join(project, 'blob.bin')), (e: AppFailure) => e.error.code === 'unsupported-file');
  const files = new FileService(existsSync(FD) ? FD : null);
  const { attachments, rejected } = await files.register([path.join(project, 'image.png'), path.join(project, 'src', 'parser.ts'), path.join(project, 'blob.bin')]);
  assert.deepEqual(attachments.map((a) => [a.name, a.kind]), [['image.png', 'image'], ['parser.ts', 'text']]);
  assert.deepEqual(rejected, [{ name: 'blob.bin', reason: 'unsupported-file' }]);
  const transcript = async (id: string) => (id === '01a220c8-44c3-77b4-bf2f-af9327bb033c' ? { title: 'Old "chat"', text: 'we decided X' } : null);
  const built = await files.buildPrompt('Review this', [
    { kind: 'upload', token: attachments[0]!.token },
    { kind: 'upload', token: attachments[1]!.token },
    { kind: 'chat', sessionId: '01a220c8-44c3-77b4-bf2f-af9327bb033c' },
  ], { cwd: project, transcript });
  assert.equal(built.images.length, 1);
  assert.equal(built.images[0]?.mimeType, 'image/png');
  assert.equal(built.images[0]?.data, PNG.toString('base64'));
  assert.ok(built.message.includes(`<file name="${path.join(project, 'src', 'parser.ts')}">\nexport const parse = 1;\n\n</file>\n`));
  assert.ok(built.message.includes('<chat title="Old &quot;chat&quot;" session="01a220c8-44c3-77b4-bf2f-af9327bb033c">\nwe decided X\n</chat>\n'));
  assert.ok(built.message.endsWith('Review this'));
  assert.equal((await files.buildPrompt('Review this', [{ kind: 'upload', token: attachments[0]!.token }], { cwd: project, transcript })).images.length, 1, 'a prompt pi did not take can be sent again');
  built.taken();
  await assert.rejects(files.buildPrompt('x', [{ kind: 'upload', token: attachments[0]!.token }], { cwd: project, transcript }), (e: AppFailure) => e.error.code === 'not-found', 'tokens are single-use');
  for (const bad of ['../secret.txt', '/etc/passwd', 'link.txt']) {
    await assert.rejects(files.buildPrompt('x', [{ kind: 'file', path: bad }], { cwd: project, transcript }), (e: AppFailure) => e.error.code === 'outside-project', bad);
  }
  const fromProject = await files.buildPrompt('x', [{ kind: 'file', path: 'src/parser.ts' }], { cwd: project, transcript });
  assert.match(fromProject.message, /export const parse/);
  if (existsSync(FD)) {
    const folder = await files.buildPrompt('x', [{ kind: 'file', path: 'src/' }], { cwd: project, transcript });
    assert.ok(folder.message.includes('\nsrc/deep/\nsrc/deep/lexer.ts\nsrc/parser.ts\n') || /src\/deep\/lexer\.ts/.test(folder.message), folder.message);
  }
});

test('attachments the model could misread: a picture with another extension, other encodings, closing tags, a cut folder', async () => {
  const dir = path.join(tmp, 'odd');
  await mkdir(path.join(dir, 'many'), { recursive: true });
  await writeFile(path.join(dir, 'shot.jpg'), PNG);
  assert.deepEqual(await classifyFile(path.join(dir, 'shot.jpg')), { kind: 'image', mimeType: 'image/png', size: PNG.length });
  await writeFile(path.join(dir, 'cp1251.txt'), Buffer.from([0xcf, 0xf0, 0xe8]));
  await writeFile(path.join(dir, 'a.xlf'), '\ufeff<file id="1">\nhello\n</file>\n<note/>');
  const files = new FileService(existsSync(FD) ? FD : null);
  const message = async (file: string) => (await files.buildPrompt('my question', [{ kind: 'file', path: file }], { cwd: dir, transcript: async () => null })).message;
  assert.match(await message('cp1251.txt'), /\[This file is not valid UTF-8/);
  const xliff = await message('a.xlf');
  assert.equal(typedText(xliff), 'my question');
  assert.deepEqual(splitBlocks(xliff).blocks.map((b) => b.body), ['\n<file id="1">\nhello\n<\\/file>\n<note/>\n']);
  if (existsSync(FD)) {
    for (let i = 0; i < 200; i++) await writeFile(path.join(dir, 'many', `f${i}`), '');
    assert.doesNotMatch(await message('many/'), /has more/);
    await writeFile(path.join(dir, 'many', 'last'), '');
    assert.match(await message('many/'), /\n\[the folder has more: only 200 of its entries are listed\]\n<\/file>/);
  }
});

test('isPathInside is lexical and case-folds on Windows', () => {
  assert.ok(isPathInside('/a/b', '/a/b/c'));
  assert.ok(isPathInside('/a/b', '/a/b'));
  assert.ok(!isPathInside('/a/b', '/a/bc'));
  assert.ok(!isPathInside('/a/b', '/a/b/../c'));
  assert.ok(isPathInside('C:\\Users\\Me', 'c:\\users\\me\\x', 'win32'));
});

test('samePath ignores separators, drive-letter case and trailing slashes on Windows, not case on POSIX', () => {
  assert.ok(samePath('C:\\data\\sessions/abc/subagents', 'c:\\Data\\sessions\\abc\\subagents\\', 'win32'));
  assert.ok(samePath('/a/b/', '/a/./b', 'linux'));
  assert.ok(!samePath('/a/B', '/a/b', 'darwin'), 'POSIX keys keep case, as pi does');
});

test('validators reject unknown fields, wrong types and malformed ids', () => {
  const check = obj({ sessionId, name: optional(str({ max: 5 })) });
  assert.deepEqual(check({ sessionId: '01a220c8-44c3-77b4-bf2f-af9327bb033c' }, 'arg'), { sessionId: '01a220c8-44c3-77b4-bf2f-af9327bb033c' });
  for (const bad of [null, [], { sessionId: '../x' }, { sessionId: '01a220c8-44c3-77b4-bf2f-af9327bb033c', extra: 1 }, { sessionId: '01a220c8-44c3-77b4-bf2f-af9327bb033c', name: 'toolong' }, { sessionId: 7 }]) {
    assert.throws(() => check(bad, 'arg'), (e: AppFailure) => e.error.code === 'invalid-argument', JSON.stringify(bad));
  }
  assert.throws(() => absPath('relative/path', 'p'), (e: AppFailure) => e.error.code === 'invalid-argument');
  const shape = variant('kind', { a: obj({ kind: oneOf(['a'] as const), n: str({ max: 3 }) }), b: obj({ kind: oneOf(['b'] as const) }) });
  assert.deepEqual(shape({ kind: 'b' }, 'x'), { kind: 'b' });
  for (const bad of [{ kind: 'c' }, { kind: 'a' }, { kind: 'toString' }, null]) assert.throws(() => shape(bad, 'x'), (e: AppFailure) => e.error.code === 'invalid-argument', JSON.stringify(bad));
  assert.deepEqual(validFields(AGENT_FIELDS, { maxRetries: 4, reserveTokens: -1, codemode: 'nope', extra: 1, shellPath: '/no/such/shell' }), { maxRetries: 4 }, 'stored values: valid fields kept, the rest dropped');
});

test('a shell must be a program, not a folder or a text file', () => {
  const file = path.join(tmp, 'secret.txt');
  assert.equal(shellPath(process.execPath, 'shell'), process.execPath);
  assert.equal(shellPath(' ', 'shell'), '');
  // Windows has no permission to run a file.
  for (const bad of [tmp, path.join(tmp, 'none'), ...(process.platform === 'win32' ? [] : [file])]) assert.throws(() => shellPath(bad, 'shell'), (e: AppFailure) => e.error.code === 'invalid-argument', bad);
});

test('handlers validate before touching services and only accept known projects', async () => {
  const touched: string[] = [];
  const stub = new Proxy({}, { get: (_t, prop) => (prop === 'then' ? undefined : (...args: unknown[]) => { touched.push(String(prop)); return Promise.resolve(args); }) });
  const worktreeCwd = path.join(tmp, 'worktrees', 'x');
  const noFolderCwd = path.join(tmp, 'nofolder', 'y');
  const handlers = createHandlers({
    // Lookups only: the session list says which worktree folders are known.
    sessions: { list: () => [{ kind: 'project', cwd: worktreeCwd, worktree: { root: worktreeCwd, branch: 'nullcode/x' } }, { kind: 'nofolder', cwd: noFolderCwd, worktree: null }], sessionsDirOf: () => path.join(project, 'no-sessions') } as never,
    index: { list: () => [{ kind: 'project', cwd: project, project, worktree: null }] } as never,
    places: { projectOf: (p: string) => p } as never,
    sandbox: stub as never,
    settings: { trustOf: () => undefined } as never,
    secrets: stub as never,
    mcp: stub as never,
    checkMcp: async () => ({ state: 'connected', tools: 0 }),
    catalog: stub as never,
    files: stub as never,
    checkpoints: stub as never,
    changes: stub as never,
    subagents: stub as never,
    processes: stub as never,
    speech: stub as never,
    systemInfo: () => { throw new Error('unused'); },
    checkForUpdate: () => { throw new Error('unused'); },
    pickFolder: async () => null,
    pickFiles: async () => [],
    revealDataFolder: async () => {},
    openExternal: async (url) => { touched.push(`open ${url}`); },
    writeClipboard: async (text) => { touched.push(`clip ${text.length}`); },
    openTerminal: async (dir) => { touched.push(`terminal ${dir}`); },
    revealFile: (file) => { touched.push(`reveal ${file}`); },
    openInEditor: async (file) => { touched.push(`edit ${file}`); },
    browser: stub as never,
  });
  const bad = await dispatch(handlers['sessions.open'], { sessionId: 'x' });
  assert.equal(!bad.ok && bad.error.code, 'invalid-argument');
  const unknown = await dispatch(handlers['files.list'], { projectPath: tmp });
  assert.equal(!unknown.ok && unknown.error.code, 'not-found');
  const emptyPrompt = await dispatch(handlers['turn.prompt'], { sessionId: '01a220c8-44c3-77b4-bf2f-af9327bb033c', text: '  ' });
  assert.equal(!emptyPrompt.ok && emptyPrompt.error.code, 'invalid-argument');
  assert.deepEqual(touched, []);
  const listed = await dispatch(handlers['files.list'], { projectPath: project, query: 'p' });
  assert.equal(listed.ok, true);
  assert.deepEqual(touched, ['list']);
  assert.equal((await dispatch(handlers['files.list'], { projectPath: worktreeCwd })).ok, true, 'a worktree session folder is known too');
  assert.equal((await dispatch(handlers['files.list'], { projectPath: noFolderCwd })).ok, true, 'so is the own folder of a session without a project folder');
  const parent = await dispatch(handlers['files.list'], { projectPath: path.dirname(noFolderCwd) });
  assert.equal(!parent.ok && parent.error.code, 'not-found', 'not the folder that holds such folders');
  const picked = await dispatch(handlers['projects.pick'], undefined);
  assert.deepEqual(picked, { ok: true, value: null });
  touched.length = 0;
  const outside = await dispatch(handlers['projects.openTerminal'], { path: tmp });
  assert.equal(!outside.ok && outside.error.code, 'not-found', 'the terminal opens only in a known folder');
  assert.deepEqual(await dispatch(handlers['projects.openTerminal'], { path: worktreeCwd }), { ok: true, value: null });
  assert.deepEqual(touched, [`terminal ${worktreeCwd}`]);
});

test('openExternal opens only http(s) URLs without credentials, in their parsed form', async () => {
  const opened: string[] = [];
  const handlers = createHandlers({ openExternal: async (url: string) => { opened.push(url); } } as never);
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,x', 'https://user:pw@example.com/', 'mailto:a@b.c', 'http://', 'src/a.ts', '', 'https://x.y/' + 'a'.repeat(8192), 7]) {
    const r = await dispatch(handlers['system.openExternal'], { url });
    assert.equal(!r.ok && r.error.code, 'invalid-argument', String(url).slice(0, 40));
  }
  assert.equal((await dispatch(handlers['system.openExternal'], { url: 'https://x.y', extra: 1 })).ok, false);
  assert.deepEqual(await dispatch(handlers['system.openExternal'], { url: 'HTTPS://Example.com/a b?q=1#h' }), { ok: true, value: null });
  assert.deepEqual(await dispatch(handlers['system.openExternal'], { url: 'http://localhost:3000/' }), { ok: true, value: null });
  assert.deepEqual(opened, ['https://example.com/a%20b?q=1#h', 'http://localhost:3000/']);
});

test('the clipboard call checks type and size', async () => {
  const touched: string[] = [];
  const handlers = createHandlers({ writeClipboard: async (text: string) => { touched.push(`clip ${text.length}`); } } as never);
  assert.deepEqual(await dispatch(handlers['clipboard.writeText'], { text: 'привет' }), { ok: true, value: null });
  for (const bad of [{ text: 5 }, { text: 'x'.repeat(CLIPBOARD_MAX_CHARS + 1) }, { text: 'a', extra: true }, null]) {
    const r = await dispatch(handlers['clipboard.writeText'], bad);
    assert.equal(!r.ok && r.error.code, 'invalid-argument');
  }
  assert.deepEqual(touched, ['clip 6']);
});

test('a rename blocked by a reader is tried again on Windows only, a few times', () => {
  const error = (code: string) => Object.assign(new Error(code), { code });
  for (const code of ['EPERM', 'EACCES', 'EBUSY']) assert.equal(isBusyRename(error(code), 0, 'win32'), true, code);
  assert.equal(isBusyRename(error('ENOENT'), 0, 'win32'), false);
  assert.equal(isBusyRename(error('EPERM'), 0, 'linux'), false, 'elsewhere it is a real permission error');
  assert.equal(isBusyRename(error('EPERM'), 6, 'win32'), false, 'the reader never let go');
});

test('pasted files: told by content, named by their last segment, kept until the prompt went out', async () => {
  const service = new FileService(null);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const { attachments, rejected } = service.add([
    { name: 'image.png', data: new Uint8Array(png) },
    { name: '..\\up/../notes "a".txt', data: new TextEncoder().encode('привет') },
    { name: 'app.bin', data: new Uint8Array([1, 0, 2]) },
    { name: 'big.txt', data: new Uint8Array(FILE_LIMITS.textBytes + 1).fill(65) },
  ]);
  assert.deepEqual(attachments.map((a) => [a.name, a.kind]), [['image.png', 'image'], ['notes "a".txt', 'text']]);
  assert.deepEqual(rejected, [{ name: 'app.bin', reason: 'unsupported-file' }, { name: 'big.txt', reason: 'too-large' }]);
  const prompt = () => service.buildPrompt('look', attachments.map((a) => ({ kind: 'upload', token: a.token })), { cwd: '/', transcript: async () => null });
  const { message, images, taken } = await prompt();
  assert.equal(message, '<file name="image.png"></file>\n<file name="notes &quot;a&quot;.txt">\nпривет\n</file>\nlook');
  assert.deepEqual(images, [{ type: 'image', mimeType: 'image/png', data: png.toString('base64') }]);
  taken();
  await assert.rejects(prompt(), /expired/);
});

test('pasted files that wait too long make room for new ones', () => {
  const service = new FileService(null);
  const picture = new Uint8Array(19 * 1024 * 1024);
  picture.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 0; i < 12; i++) assert.equal(service.add([{ name: `${i}.png`, data: picture }]).attachments.length, 1);
  assert.equal(service.add([{ name: 'note.txt', data: new Uint8Array([65]) }]).rejected.length, 0);
});
