import assert from 'node:assert/strict';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { subagentsDir } from '../src/main/session-paths.ts';
import { before, test } from 'node:test';
import { activeBranch, planFork } from '../src/shared/fork.ts';
import { parseSessionFile, readSessionText, titleFromMessage } from '../src/main/sessions/parse.ts';
import { cleanTitle, GENERATED_TITLE_MAX, TITLE_INPUT_MAX, titleInput } from '../src/shared/titles.ts';
import { SessionIndex } from '../src/main/sessions/session-index.ts';
import { dataPaths, inNoFolderDirs, isNoFolder } from '../src/main/paths.ts';
import type { SessionEntry } from '../src/shared/pi-types.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await tempDir('nullcode-sessions-');
let sessionsDir = '';
let noFolder = { noFolderDir: '', legacyNoFolderDir: '' };

const ID_A = '01a220c8-44c3-77b4-bf2f-af9327bb033c';
const ID_B = '01a220ca-6b38-72bf-ab80-911645047366';
const ID_C = '01a220cb-0000-7000-8000-000000000001';

const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const msg = (id: string, parentId: string | null, role: string, content: unknown, ts = 1795846325486) => ({ type: 'message', id, parentId, timestamp: '2026-11-28T06:12:05.443Z', message: { role, content, timestamp: ts } });

before(async () => {
  sessionsDir = path.join(tmp, 'sessions');
  noFolder = { noFolderDir: path.join(tmp, 'nofolder'), legacyNoFolderDir: path.join(tmp, 'justchats') };
  // Flat: every transcript next to the others, each session's data folder beside it.
  const projDir = sessionsDir;
  const chatDir = sessionsDir;
  await mkdir(subagentsDir(sessionsDir, ID_A), { recursive: true });
  await writeFile(path.join(subagentsDir(sessionsDir, ID_A), 'x_sa-0000000001.jsonl'), line({ type: 'session', version: 3, id: 'sa-0000000001', timestamp: 't', cwd: '/work/proj' }));
  const fileA = path.join(projDir, `2026-11-28T06-12-05-443Z_${ID_A}.jsonl`);
  await writeFile(fileA, [
    line({ type: 'session', version: 3, id: ID_A, timestamp: '2026-11-28T06:12:05.443Z', cwd: '/work/proj' }),
    line({ type: 'model_change', id: 'aaaaaaa1', parentId: null, timestamp: 't', provider: 'opencode-go', modelId: 'glm-5.3' }),
    line({ type: 'thinking_level_change', id: 'aaaaaaa2', parentId: 'aaaaaaa1', timestamp: 't', thinkingLevel: 'low' }),
    line(msg('aaaaaaa3', 'aaaaaaa2', 'system', '')),
    line(msg('aaaaaaa4', 'aaaaaaa3', 'user', [{ type: 'text', text: '<file name="/x/a.ts">\nconst a = 1;\n</file>\n  Fix the   parser\nplease' }], 1795846325486)),
    '{"type":"message", broken\n',
    line(msg('aaaaaaa5', 'aaaaaaa4', 'assistant', [{ type: 'thinking', thinking: 'secret thoughts' }, { type: 'text', text: 'The tokenizer needle is here.' }], 1795846399000)),
  ].join(''));
  await writeFile(path.join(projDir, `2026-11-28T06-14-26-361Z_${ID_B}.jsonl`), [
    line({ type: 'session', version: 3, id: ID_B, timestamp: '2026-11-28T06:14:26.361Z', cwd: '/work/proj', parentSession: fileA }),
    line({ type: 'session_info', id: 'bbbbbbb1', parentId: null, timestamp: 't', name: 'Branch name' }),
    line(msg('bbbbbbb2', 'bbbbbbb1', 'user', 'hello')),
  ].join(''));
  await writeFile(path.join(chatDir, `x_${ID_C}.jsonl`), [
    line({ type: 'session', version: 3, id: ID_C, timestamp: '2026-11-28T07:00:00.000Z', cwd: path.join(noFolder.legacyNoFolderDir, 'abc') }),
    line(msg('ccccccc1', null, 'user', 'folderless question')),
  ].join(''));
  await writeFile(path.join(chatDir, 'not-a-session.jsonl'), line({ type: 'other' }));
  await writeFile(path.join(chatDir, 'ignored.txt'), 'x');
});

test('generated titles: the typed text goes in, one clean line comes out', () => {
  assert.equal(titleInput('<file name="/p/a.ts">\nconst a = 1;\n</file>\n  Fix the parser\n'), 'Fix the parser');
  assert.equal(titleInput('<file name="/p/shot.png"></file>\n'), '');
  assert.equal(titleInput('x'.repeat(TITLE_INPUT_MAX + 10)).length, TITLE_INPUT_MAX);
  assert.equal(cleanTitle('Fix login redirect loop'), 'Fix login redirect loop');
  assert.equal(cleanTitle('<think>the user wants…</think>\n\n  "Исправить   цикл редиректа."  \nextra'), 'Исправить цикл редиректа');
  assert.equal(cleanTitle('Title: **Dark theme for the site**'), 'Dark theme for the site');
  assert.equal(cleanTitle('Название: «Тёмная тема»'), 'Тёмная тема');
  assert.equal(cleanTitle('# Parser fix'), 'Parser fix');
  assert.equal(cleanTitle('  \n<think>x</think>'), null);
  assert.equal(cleanTitle('<think>The user wants to fix'), null, 'an unclosed thinking block');
  assert.equal(cleanTitle('"parse" vs "tokenize"'), '"parse" vs "tokenize"');
  assert.equal(cleanTitle('__init__ import error'), '__init__ import error');
  assert.equal(cleanTitle('`parse.ts` cleanup'), '`parse.ts` cleanup');
  assert.equal(cleanTitle('*Parser fix*'), 'Parser fix');
  assert.equal(cleanTitle('"Don\'t retry on 404"'), "Don't retry on 404");
  assert.equal(cleanTitle("'Cache keys'"), 'Cache keys');
  const long = cleanTitle('word '.repeat(30))!;
  assert.ok(long.length <= GENERATED_TITLE_MAX && long.endsWith('…') && !long.includes(' …'), long);
});

test('titles drop inline attachments and collapse whitespace', () => {
  assert.equal(titleFromMessage('<file name="a">\nbody\n</file>\n  Fix   it\n'), 'Fix it');
  assert.equal(titleFromMessage('<chat title="t" session="s">\nx\n</chat>\nAsk'), 'Ask');
  assert.equal(titleFromMessage('x'.repeat(300)).length, 200);
});

test('parseSessionFile reads header, model, effort, first message, counts and text', async () => {
  const file = path.join(sessionsDir, `2026-11-28T06-12-05-443Z_${ID_A}.jsonl`);
  const parsed = await parseSessionFile(file);
  assert.ok(parsed);
  const s = parsed.session;
  assert.equal(s.id, ID_A);
  assert.equal(s.cwd, '/work/proj');
  assert.equal(s.firstMessage, 'Fix the parser please');
  assert.equal(s.messageCount, 2);
  assert.deepEqual(s.model, { provider: 'opencode-go', id: 'glm-5.3' });
  assert.equal(s.thinkingLevel, 'low');
  assert.equal(s.modifiedAt, new Date(1795846399000).toISOString());
  const text = (await readSessionText(file, 10_000)) ?? '';
  assert.match(text, /tokenizer needle/);
  assert.doesNotMatch(text, /secret thoughts/);
  assert.equal((await readSessionText(file, 5))?.length, 6, 'text stops at the limit');
  assert.equal(await parseSessionFile(path.join(sessionsDir, 'not-a-session.jsonl')), null);
  assert.equal(await readSessionText(path.join(sessionsDir, 'not-a-session.jsonl'), 100), null);
});

test('an appended file is parsed from where the last parse ended; a rewritten one from the start', async () => {
  const file = path.join(tmp, 'grow.jsonl');
  await writeFile(file, line({ type: 'session', version: 3, id: ID_C, timestamp: '2026-11-28T07:00:00.000Z', cwd: '/w' }) + line(msg('ddddddd1', null, 'user', 'first')) + '{"type":"message","id":"ddd');
  const first = await parseSessionFile(file);
  assert.equal(first?.session.messageCount, 1);
  await writeFile(file, line({ type: 'session', version: 3, id: ID_C, timestamp: '2026-11-28T07:00:00.000Z', cwd: '/w' }) + line(msg('ddddddd1', null, 'user', 'first')) + line(msg('ddddddd2', 'ddddddd1', 'assistant', 'reply', 1795846400000)));
  const grown = await parseSessionFile(file, { from: first!.state });
  assert.equal(grown?.session.messageCount, 2, 'the unterminated line is read again once complete');
  assert.equal(grown?.session.modifiedAt, new Date(1795846400000).toISOString());
  await appendFile(file, line({ type: 'session_info', id: 'ddddddd3', parentId: 'ddddddd2', timestamp: 't', name: 'Grown' }));
  const named = await parseSessionFile(file, { from: grown!.state });
  assert.equal(named?.session.name, 'Grown');
  assert.equal(named?.session.messageCount, 2);
  await writeFile(file, line({ type: 'session', version: 4, id: ID_C, timestamp: '2026-11-28T07:00:00.000Z', cwd: '/w' }) + line(msg('ddddddd1', null, 'user', 'migrated')) + line(msg('ddddddd2', 'ddddddd1', 'assistant', 'reply')) + line(msg('ddddddd4', 'ddddddd2', 'user', 'more')));
  const rewritten = await parseSessionFile(file, { from: named!.state });
  assert.equal(rewritten?.session.messageCount, 3, 'a changed header means a full parse');
  assert.equal(rewritten?.session.firstMessage, 'migrated');
  await rm(file);
});

test('the index groups projects and sessions without a folder (in the old justchats/ too), links branches and searches', async () => {
  const index = new SessionIndex(sessionsDir, noFolder, { perSession: 1000, total: 10_000 });
  const changes: number[] = [];
  index.on('changed', () => changes.push(1));
  assert.equal(await index.refresh(), true);
  assert.equal(await index.refresh(), false, 'unchanged files are not re-parsed');
  assert.equal(changes.length, 1);
  const list = index.list();
  assert.deepEqual(list.map((s) => s.id).sort(), [ID_A, ID_B, ID_C].sort(), 'transcripts only: a subagent file in a data folder is not a session');
  assert.equal(index.get(ID_B)?.parentId, ID_A);
  assert.equal(index.get(ID_B)?.name, 'Branch name');
  assert.equal(index.get(ID_C)?.kind, 'nofolder');
  assert.equal(index.get(ID_A)?.kind, 'project');
  const byTitle = await index.search('branch', 10);
  assert.deepEqual(byTitle.map((h) => [h.sessionId, h.field]), [[ID_B, 'title']]);
  const byText = await index.search('TOKENIZER', 10);
  assert.equal(byText[0]?.sessionId, ID_A);
  assert.equal(byText[0]?.field, 'text');
  assert.match(byText[0]?.snippet ?? '', /tokenizer needle/);
  assert.deepEqual(await index.search('nothing matches this', 10), []);
  assert.match((await index.transcript(ID_A, 100)) ?? '', /Fix the/);
});

const entries: SessionEntry[] = [
  { type: 'model_change', id: 'e0000000', parentId: null, timestamp: 't', provider: 'opencode-go', modelId: 'm' },
  { type: 'message', id: 'e0000001', parentId: 'e0000000', timestamp: 't', message: { role: 'user', content: 'q1' } },
  { type: 'message', id: 'e0000002', parentId: 'e0000001', timestamp: 't', message: { role: 'assistant', content: [], stopReason: 'toolUse' } },
  { type: 'message', id: 'e0000003', parentId: 'e0000002', timestamp: 't', message: { role: 'toolResult', toolCallId: 'c', toolName: 'read', content: [], isError: false } },
  { type: 'message', id: 'e0000004', parentId: 'e0000003', timestamp: 't', message: { role: 'assistant', content: [], stopReason: 'stop' } },
  { type: 'message', id: 'e0000005', parentId: 'e0000004', timestamp: 't', message: { role: 'user', content: 'q2' } },
  { type: 'message', id: 'e0000006', parentId: 'e0000005', timestamp: 't', message: { role: 'assistant', content: [], stopReason: 'stop' } },
  // Another branch from e0000004 that is not active.
  { type: 'message', id: 'e0000007', parentId: 'e0000004', timestamp: 't', message: { role: 'user', content: 'other' } },
];

test('a session\'s own folder lies inside nofolder/ or the old justchats/, never is one of them', () => {
  const paths = dataPaths(path.resolve('/data'));
  for (const dir of [paths.noFolderDir, paths.legacyNoFolderDir]) {
    assert.equal(isNoFolder(paths, path.join(dir, 'abc')), true, dir);
    assert.equal(isNoFolder(paths, dir), false, `${dir} itself`);
    assert.equal(inNoFolderDirs(paths, dir), true, `${dir} is not a project`);
  }
  for (const other of [path.resolve('/data'), path.resolve('/data/nofolders/abc'), path.resolve('/work/app')]) {
    assert.equal(isNoFolder(paths, other), false, other);
    assert.equal(inNoFolderDirs(paths, other), false, other);
  }
});

test('fork planning: user → fork there; assistant → next user or clone', () => {
  assert.deepEqual(activeBranch(entries, 'e0000006').map((e) => e.id), ['e0000000', 'e0000001', 'e0000002', 'e0000003', 'e0000004', 'e0000005', 'e0000006']);
  assert.deepEqual(planFork(entries, 'e0000006', 'e0000005'), { mode: 'fork', entryId: 'e0000005', prefill: true });
  assert.deepEqual(planFork(entries, 'e0000006', 'e0000002'), { mode: 'fork', entryId: 'e0000005', prefill: false });
  assert.deepEqual(planFork(entries, 'e0000006', 'e0000004'), { mode: 'fork', entryId: 'e0000005', prefill: false });
  assert.deepEqual(planFork(entries, 'e0000006', 'e0000006'), { mode: 'clone' });
  const offBranch = planFork(entries, 'e0000006', 'e0000007');
  assert.equal(offBranch.mode === 'error' && offBranch.error.code, 'not-found');
  const notMessage = planFork(entries, 'e0000006', 'e0000000');
  assert.equal(notMessage.mode === 'error' && notMessage.error.code, 'invalid-argument');
  const toolResult = planFork(entries, 'e0000006', 'e0000003');
  assert.equal(toolResult.mode, 'error');
});
