import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { createHandlers, dispatch } from '../src/main/api.ts';
import type { AppErrorCode } from '../src/shared/errors.ts';
import type { Activity } from '../src/shared/activity.ts';
import { activityText } from '../src/renderer/logic/activity.ts';
import type { AssistantMessage, PiEvent, SessionEntry, Usage } from '../src/shared/pi-types.ts';
import { locale, ruCount, tx } from '../src/renderer/i18n.ts';
import { baseName, matchTrigger, mentionedPaths, parentOf, slashCommand, tokenAt, visibleEntries, withPlainMentions } from '../src/renderer/logic/completer.ts';
import { activeBranch } from '../src/shared/fork.ts';
import { splitQuery } from '../src/shared/fuzzy.ts';
import { findIn, pattern } from '../src/renderer/logic/find.ts';
import { languageOf, pieces, tokenize, type Open } from '../src/renderer/logic/highlight.ts';
import { fits, isInDiff, isSameChange, isSameLine, openAtFirst, reconcile, reviewMessage, runStarts, textLines, widened } from '../src/renderer/logic/review.ts';
import { diffStats, foldContext, lineDiff, numberLines, parsePatch, toHunks } from '../src/shared/diff.ts';
import { ERROR_TEXT, errorText, refusedValue } from '../src/renderer/logic/errors.ts';
import { fmtAgo, fmtDuration, fmtFullTime, fmtK, fmtSize, fmtWhen } from '../src/renderer/logic/format.ts';
import { decodeEntities, parseGrowing, parseMarkdown, type MarkdownPrefix, type Token } from '../src/renderer/logic/markdown.ts';
import { addLocal, answerUi, appendEntries, applyEvent, applyEvents, contextTokens, emptyTranscript, fromEntries, lastEntryId, parseUserText, resultImages, type Item, type Transcript, withoutLocal } from '../src/renderer/logic/transcript.ts';
import { buildTree, chainOf, crumbs, sessionMark, type TreeNode, type TreeSession } from '../src/renderer/logic/tree.ts';
import { FAVORITES_LIMIT, favoriteModels, loadUsage, recordUse, type ModelUsage } from '../src/renderer/logic/favorites.ts';
import { clampLevel, modelGroups, providerHit } from '../src/renderer/logic/models.ts';
import { jsonProblem, jsonTokens, linePaths, withModel, withoutModel } from '../src/renderer/logic/json.ts';
import { fieldHint } from '../src/renderer/logic/model-hints.ts';
import { terminalText } from '../src/shared/terminal.ts';
import { firstNew, firstNewSince, loadUnread, markRead, markUnread, pruneUnread, seenItems, type Unread } from '../src/renderer/logic/unread.ts';
import { MODEL_FIELDS, type ModelInfo } from '../src/shared/api.ts';

const fixture = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'mock', 'recorded-session.json'), 'utf8')) as {
  prompt: string;
  events: PiEvent[];
  entries: { entries: SessionEntry[]; leafId: string };
};

const replay = (events: PiEvent[], start: Transcript = emptyTranscript()) => events.reduce((t, e, i) => applyEvent(t, e, 1000 + i * 10), start);
const shape = (items: Item[]) => items.map((i) => (i.kind === 'tool' ? `tool:${i.name}:${i.status}` : i.kind === 'text' || i.kind === 'user' ? `${i.kind}:${i.text.slice(0, 20)}` : i.kind));

test('live events of a recorded turn become user, thinking, text and tool items', () => {
  const t = replay(fixture.events);
  assert.equal(t.streaming, false);
  assert.deepEqual(shape(t.items), [
    'user:Add a section about ',
    'thinking',
    'text:Let me look at the p',
    'tool:bash:done',
    'tool:read:done',
    'thinking',
    'tool:write:done',
    'tool:edit:done',
    'text:Done. What changed:\n',
  ]);
  const thinking = t.items.filter((i) => i.kind === 'thinking');
  assert.ok(thinking.every((i) => !i.live && i.durationMs !== null), 'thinking blocks end with a duration');
  assert.equal(Object.keys(t.thinkDur).length, 2);
  const bash = t.items.find((i) => i.kind === 'tool' && i.name === 'bash');
  assert.ok(bash?.kind === 'tool' && bash.output.includes('package.json') && bash.args['command'] === 'ls -1 && cat package.json');
  const edit = t.items.find((i) => i.kind === 'tool' && i.name === 'edit');
  assert.ok(edit?.kind === 'tool' && typeof (edit.details as { patch?: string }).patch === 'string');
  assert.ok(t.ctx !== null && t.ctx > 0, 'the last completed request sets the context size');
  assert.equal(t.live, null);
});

test('context meter: never drops to a partial streaming count; newer requests and compaction update it', () => {
  const usage = (totalTokens: number) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
  let t: Transcript = { ...emptyTranscript(), ctx: 8800 };
  assert.equal(contextTokens(t, 1000), 8800, 'the transcript value wins over older stats');
  assert.equal(contextTokens(emptyTranscript(), 1234), 1234, 'stats when the transcript knows nothing');
  assert.equal(contextTokens(emptyTranscript(), null), 0);
  t = applyEvent(t, { type: 'agent_start' }, 0);
  t = applyEvent(t, { type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } }, 0);
  t = applyEvent(t, { type: 'message_update', usage: usage(110), assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'x' } }, 0);
  assert.equal(t.live, 110);
  assert.equal(contextTokens(t, 8800), 8800, 'a smaller live count does not replace the known size');
  t = applyEvent(t, { type: 'message_update', usage: usage(9500), assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'y' } }, 0);
  assert.equal(contextTokens(t, 8800), 9500, 'a larger live count shows');
  t = applyEvent(t, { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'xy' }], stopReason: 'toolUse', usage: usage(9600) } }, 0);
  assert.equal(t.ctx, 9600);
  assert.equal(contextTokens(t, 8800), 9600, 'the completed request replaces the known size');
  t = applyEvent(t, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'x', usage: usage(5) } }, 0);
  assert.equal(t.ctx, 9600, 'failed responses do not count');
  t = applyEvent(t, { type: 'compaction_start', reason: 'manual' }, 0);
  t = applyEvent(t, { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'S', tokensBefore: 9600, estimatedTokensAfter: 1700 } }, 0);
  t = applyEvent(t, { type: 'agent_settled', aborted: false }, 0);
  assert.equal(contextTokens(t, null), 1700, 'after compaction: the estimate');
  const compacted: SessionEntry[] = [
    { type: 'message', id: 'a0000001', parentId: null, timestamp: '', message: { role: 'user', content: 'q' } },
    { type: 'message', id: 'a0000002', parentId: 'a0000001', timestamp: '', message: { role: 'assistant', content: [{ type: 'text', text: 'a' }], stopReason: 'stop', usage: usage(9600) } },
    { type: 'compaction', id: 'a0000003', parentId: 'a0000002', timestamp: '', summary: 'S', firstKeptEntryId: 'a0000002', tokensBefore: 9600 } as SessionEntry,
  ];
  assert.equal(fromEntries(compacted, 'a0000003', t).ctx, 1700, 'a rebuild keeps the live compaction estimate');
  const after = (u: Transcript) => u.items.flatMap((i) => (i.kind === 'compaction' ? [i.tokensAfter] : []));
  const next: SessionEntry[] = [...compacted, { type: 'compaction', id: 'a0000004', parentId: 'a0000003', timestamp: '', summary: 'S2', firstKeptEntryId: 'a0000002', tokensBefore: 5000 } as SessionEntry];
  const rebuilt = fromEntries(compacted, 'a0000003', t);
  assert.deepEqual(after(rebuilt), [1700], 'and its line');
  assert.equal(fromEntries(compacted, 'a0000003', rebuilt).items[2], rebuilt.items[2]);
  const second = applyEvent(rebuilt, { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, result: { summary: 'S2', tokensBefore: 5000, estimatedTokensAfter: 900 } }, 0);
  assert.deepEqual(after(fromEntries(next, 'a0000004', second)), [1700, 900]);
  assert.equal(fromEntries(next, 'a0000004', rebuilt).ctx, null, 'an estimate is only for its own compaction');
  assert.equal(fromEntries(compacted, 'a0000003').ctx, null, 'opened later: unknown until the next response');
  assert.equal(fromEntries(compacted, 'a0000002').ctx, 9600);
});

test('a long session rebuilds incrementally: only new entries are added, unchanged items keep identity', () => {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const entries: SessionEntry[] = [];
  let parent: string | null = null;
  let n = 0;
  const add = (message: unknown) => {
    const id = (++n).toString(16).padStart(8, '0');
    entries.push({ type: 'message', id, parentId: parent, timestamp: '', message } as SessionEntry);
    parent = id;
  };
  const turn = (i: number) => {
    add({ role: 'user', content: [{ type: 'text', text: `question ${i}` }] });
    add({ role: 'assistant', content: [{ type: 'text', text: `let me look ${i}` }, { type: 'toolCall', id: `call_${i}`, name: 'read', arguments: { path: `f${i}.ts` } }], stopReason: 'toolUse', usage });
    add({ role: 'toolResult', toolCallId: `call_${i}`, toolName: 'read', content: [{ type: 'text', text: `content ${i}\n`.repeat(20) }], isError: false, durationMs: 3 });
    add({ role: 'assistant', content: [{ type: 'text', text: `**answer** ${i}` }], stopReason: 'stop', usage });
  };
  for (let i = 0; i < 2500; i++) turn(i);
  const started = performance.now();
  const first = fromEntries(entries, parent);
  const log = { entries: entries.slice(), leafId: parent as string | null };
  assert.equal(first.items.length, 2500 * 4);
  assert.equal(lastEntryId(log), parent);
  const before = entries.length;
  turn(2500);
  const delta = { entries: entries.slice(before), leafId: parent as string | null };
  const merged = appendEntries(log, delta);
  assert.equal(merged.entries.length, entries.length);
  assert.equal(appendEntries(merged, delta).entries.length, entries.length, 'entries already known are skipped');
  assert.equal(appendEntries(merged, { entries: [], leafId: 'x' }).leafId, 'x');
  const next = fromEntries(merged.entries, merged.leafId, first);
  const elapsed = performance.now() - started;
  assert.equal(next.items.length, 2501 * 4);
  const changed = next.items.filter((it, i) => it !== first.items[i]);
  assert.equal(changed.length, 4, 'only the new turn has new item objects');
  assert.deepEqual(next.items, fromEntries(entries, parent).items, 'same result as a full rebuild');
  assert.ok(elapsed < 2000, `10k-entry rebuild took ${elapsed} ms`);
  assert.equal(lastEntryId(null), null);
});

test('a transcript rebuilt from entries matches the live one and carries entry ids', () => {
  const live = replay(fixture.events);
  const saved = fromEntries(fixture.entries.entries, fixture.entries.leafId, live);
  assert.deepEqual(shape(saved.items), shape(live.items));
  const user = saved.items[0]!;
  assert.ok(user.kind === 'user' && /^[0-9a-f]{8}$/.test(user.entryId ?? ''));
  assert.ok(saved.items.filter((i) => i.kind === 'text').every((i) => i.kind === 'text' && i.entryId !== null));
  assert.ok(saved.items.filter((i) => i.kind === 'thinking').every((i) => i.kind === 'thinking' && i.durationMs !== null), 'durations survive the rebuild');
  const times = (items: Item[]) => items.flatMap((i) => (i.kind === 'user' || i.kind === 'text' ? [i.at] : []));
  assert.ok(times(live.items).every((at) => at !== null));
  assert.deepEqual(times(saved.items), times(live.items), 'messages keep their times');
  const bare = fromEntries([{ type: 'message', id: 'a', parentId: null, timestamp: '2026-12-16T17:33:00.000Z', message: { role: 'user', content: 'hi' } }], 'a').items[0];
  assert.equal(bare?.kind === 'user' && bare.at, Date.UTC(2026, 11, 16, 17, 33), 'the entry time when the message has none');
  const toolIds = (items: Item[]) => items.filter((i) => i.kind === 'tool').map((i) => i.id);
  assert.deepEqual(toolIds(saved.items), toolIds(live.items), 'tool items keep their keys');
  assert.deepEqual(fromEntries(fixture.entries.entries, null).items, []);
  assert.equal(activeBranch(fixture.entries.entries, fixture.entries.leafId)[0]?.type, 'model_change');
});

test('streaming deltas build text and thinking incrementally; unchanged items keep identity', () => {
  let t = applyEvent(emptyTranscript(), { type: 'agent_start' }, 0);
  t = applyEvent(t, { type: 'message_start', message: { role: 'user', content: 'hi' } }, 0);
  t = applyEvent(t, { type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending', timestamp: 7 } }, 0);
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'hm' } }, 100);
  const user = t.items[0];
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'Hel' } }, 200);
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: 'lo' } }, 300);
  assert.equal(t.items[0], user);
  assert.deepEqual(t.items.map((i) => [i.kind, 'text' in i ? i.text : '']), [['user', 'hi'], ['thinking', 'hm'], ['text', 'Hello']]);
  assert.ok(t.items[1]?.kind === 'thinking' && t.items[1].live);
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'thinking_end', contentIndex: 0, content: 'hmm' } }, 600);
  assert.ok(t.items[1]?.kind === 'thinking' && !t.items[1].live && t.items[1].durationMs === 500);
  assert.equal(t.thinkDur['7:0'], 500);
});

test('a tool call shows its arguments while the model streams them', () => {
  let t = applyEvent(emptyTranscript(), { type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } }, 0);
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'w1', toolName: 'write' } }, 0);
  t = applyEvents(t, [
    [{ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"path":"a.txt","con' } }, 10],
    [{ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: 'tent":"hel' } }, 20],
  ]);
  assert.ok(t.items[0]?.kind === 'tool' && t.items[0].status === 'pending');
  assert.deepEqual(t.items[0].args, { path: 'a.txt', content: 'hel' });
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'w1', name: 'write', arguments: { path: 'a.txt', content: 'hello' } } } }, 30);
  assert.ok(t.items[0]?.kind === 'tool');
  assert.deepEqual(t.items[0].args, { path: 'a.txt', content: 'hello' });
  assert.deepEqual(t.argStreams, {});
});

test('a stopped turn drops the arguments still streaming', () => {
  let t = applyEvent(emptyTranscript(), { type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } }, 0);
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, id: 'w1', toolName: 'write' } }, 0);
  t = applyEvent(t, { type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: '{"path":"a' } }, 10);
  t = applyEvent(t, { type: 'agent_settled', aborted: true }, 20);
  assert.equal(t.argStreams, null);
  assert.ok(t.items[0]?.kind === 'tool' && t.items[0].status === 'cancelled');
  assert.deepEqual(t.items[0].args, { path: 'a' });
});

test('abort cancels running tools; provider errors, retries and compaction become items', () => {
  let t = applyEvent(emptyTranscript(), { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'sleep 9' } }, 0);
  t = applyEvent(t, { type: 'tool_execution_update', toolCallId: 'c1', toolName: 'bash', partialResult: { content: [{ type: 'text', text: 'tick' }] } }, 50);
  assert.ok(t.items[0]?.kind === 'tool' && t.items[0].status === 'running' && t.items[0].output === 'tick');
  t = applyEvent(t, { type: 'agent_settled', aborted: true }, 100);
  assert.deepEqual(shape(t.items), ['tool:bash:cancelled', 'notice']);

  t = applyEvent(emptyTranscript(), { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401: {"message":"Invalid API key"}' } }, 0);
  assert.ok(t.items[0]?.kind === 'error' && t.items[0].error.code === 'provider-auth' && t.items[0].error.message.startsWith('401'));

  t = applyEvent(emptyTranscript(), { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: '500' }, 0);
  t = applyEvent(t, { type: 'auto_retry_end', success: false, attempt: 3, finalError: 'gave up' }, 0);
  assert.deepEqual(t.items, [], 'the live line tells of retries');

  t = applyEvent(emptyTranscript(), { type: 'compaction_start', reason: 'threshold' }, 0);
  assert.equal(t.items.length, 0, 'the line under the chat tells of it');
  t = applyEvent(t, { type: 'compaction_end', reason: 'threshold', aborted: false, willRetry: false, result: { summary: 'S', tokensBefore: 3910, estimatedTokensAfter: 1707 } }, 0);
  assert.deepEqual(t.items[0], { kind: 'compaction', id: t.items[0]!.id, reason: 'threshold', tokensBefore: 3910, tokensAfter: 1707, summary: 'S' });
  t = applyEvent(emptyTranscript(), { type: 'compaction_start', reason: 'manual' }, 0);
  t = applyEvent(t, { type: 'compaction_end', reason: 'manual', aborted: false, willRetry: false, errorMessage: 'Compaction failed: Nothing to compact' }, 0);
  assert.deepEqual(t.items.map((i) => (i.kind === 'notice' ? i.code : i.kind)), ['compaction-failed']);
});

test('a turn a crash cut off is marked where it ended, also after later messages', () => {
  const at = { timestamp: '2026-11-28T12:00:00.000Z' };
  const entries = [
    { ...at, id: 'a', parentId: null, type: 'message', message: { role: 'user', content: 'one' } },
    { ...at, id: 'b', parentId: 'a', type: 'custom', customType: 'nc-interrupted' },
    { ...at, id: 'c', parentId: 'b', type: 'message', message: { role: 'user', content: 'two' } },
  ] as SessionEntry[];
  assert.deepEqual(fromEntries(entries, 'c').items.map((i) => (i.kind === 'notice' ? i.code : i.kind)), ['user', 'aborted', 'user']);
});

test('extension dialogs become items and record answers; notify becomes a notice', () => {
  let t = applyEvent(emptyTranscript(), { type: 'extension_ui_request', id: 'u1', method: 'confirm', title: 'Clear?' }, 0);
  t = applyEvent(t, { type: 'extension_ui_request', id: 'u2', method: 'notify', message: 'blocked', notifyType: 'warning' }, 0);
  t = applyEvent(t, { type: 'extension_ui_request', id: 'u3', method: 'setStatus' }, 0);
  assert.deepEqual(t.items.map((i) => i.kind), ['ext-ui', 'notice']);
  t = answerUi(t, 'u1', { confirmed: true });
  assert.ok(t.items[0]?.kind === 'ext-ui' && t.items[0].answer?.confirmed === true);
  t = addLocal(t, (id) => ({ kind: 'error', id, error: { code: 'no-api-key', message: 'x' } }));
  assert.equal(t.items.at(-1)?.kind, 'error');
});

test('attachment blocks of a user message become chips', () => {
  const text = '<file name="/p/src/a.ts">\nconst a = 1;\n</file>\n<file name="/p/docs/">\nx.md\n</file>\n<file name="/tmp/shot.png"></file>\n<chat title="Old &quot;plan&quot;" session="s-1">\nuser: hi\n</chat>\nPlease review';
  const parsed = parseUserText(text);
  assert.equal(parsed.text, 'Please review');
  assert.deepEqual(parsed.chips.map((c) => [c.kind, c.name]), [['file', 'a.ts'], ['folder', 'docs/'], ['image', 'shot.png'], ['chat', 'Old "plan"']]);
  assert.deepEqual(parseUserText('plain <file name="x"> text'), { chips: [], text: 'plain <file name="x"> text' });
});

const session = (id: string, parentId: string | null, minutesAgo: number, cwd = '/p/app'): TreeSession => {
  const iso = new Date(Date.UTC(2026, 10, 28, 12, 0) - minutesAgo * 60_000).toISOString();
  return { id, parentId, project: cwd, kind: cwd === 'nofolder' ? 'nofolder' : 'project', createdAt: iso, modifiedAt: iso };
};
const flat = (nodes: TreeNode[], indent = 0): string[] => nodes.flatMap((n) => [`${'  '.repeat(indent)}${n.id}@${n.depth}${n.metaParent ? `<${n.metaParent}` : ''}${n.hasKids && !n.open ? `+${n.descendants}` : ''}`, ...flat(n.children, indent + 1)]);

test('sidebar tree caps indentation at two levels and names deeper parents', () => {
  const sessions = [session('a', null, 60), session('b', 'a', 50), session('c', 'b', 40), session('d', 'c', 30), session('e', 'd', 20), session('f', 'a', 10), session('x', null, 5, '/p/other'), session('n1', null, 1, 'nofolder')];
  const groups = buildTree(sessions, null, new Set());
  assert.deepEqual(groups.map((g) => g.key), ['nofolder', '/p/other', '/p/app']);
  assert.deepEqual(flat(groups[2]!.nodes), ['a@0', '  b@1', '    c@2', '    d@3<c', '    e@4<d', '  f@1']);
});

test('collapsed branches show a hidden count; the active path stays expanded', () => {
  const sessions = [session('a', null, 60), session('b', 'a', 50), session('c', 'b', 40), session('f', 'a', 10)];
  assert.deepEqual(flat(buildTree(sessions, null, new Set(['a']))[0]!.nodes), ['a@0+3']);
  assert.deepEqual(flat(buildTree(sessions, 'c', new Set(['a', 'b']))[0]!.nodes), ['a@0', '  b@1', '    c@2', '  f@1']);
  assert.deepEqual(flat(buildTree(sessions, 'a', new Set(['a']))[0]!.nodes), ['a@0+3'], 'the active session itself can stay collapsed');
  const orphan = buildTree([session('k', 'gone', 1)], null, new Set());
  assert.deepEqual(flat(orphan[0]!.nodes), ['k@0']);
});

test('a collapsed group keeps only the active session, as a leaf', () => {
  const sessions = [session('a', null, 60), session('b', 'a', 50), session('c', 'b', 40), session('x', null, 5, '/p/other')];
  const shut = new Set(['/p/app', '/p/other']);
  const groups = buildTree(sessions, 'c', new Set(), shut);
  assert.deepEqual(groups.map((g) => [g.key, g.open, flat(g.nodes)]), [['/p/other', false, []], ['/p/app', false, ['c@0']]]);
  assert.deepEqual(flat(buildTree(sessions, 'a', new Set(), shut)[1]!.nodes), ['a@0'], 'a root with branches shows no toggle or count');
  assert.equal(buildTree(sessions, 'c', new Set(), new Set(['/p/other']))[1]!.open, true);
});

test('a collapsed group shows the marks of the sessions it hides', () => {
  const sessions = [session('a', null, 60), session('b', 'a', 50), session('c', 'b', 40), session('x', null, 5, '/p/other')];
  const hidden = (active: string | null, shut: string[]) => buildTree(sessions, active, new Set(), new Set(shut)).map((g) => g.hidden);
  assert.deepEqual(hidden('b', ['/p/app', '/p/other']), [['x'], ['a', 'c']], 'the active session is shown');
  assert.deepEqual(hidden(null, ['/p/app']), [[], ['a', 'b', 'c']]);
  assert.deepEqual([sessionMark('streaming', true), sessionMark('starting', false), sessionMark('background', true), sessionMark('background', false), sessionMark('idle', false)], ['running', 'waiting', 'unread', 'running', '']);
});

test('breadcrumbs collapse the middle beyond four entries', () => {
  const byId = new Map(['a', 'b', 'c', 'd', 'e'].map((id, i, all) => [id, { id, parentId: i ? all[i - 1]! : null }]));
  const chain = chainOf('e', byId).map((s) => s.id);
  assert.deepEqual(chain, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(crumbs(chain, false), ['a', null, 'd', 'e']);
  assert.deepEqual(crumbs(chain, true), chain);
  assert.deepEqual(crumbs(['a', 'b', 'c', 'd'], false), ['a', 'b', 'c', 'd']);
  const cyclic = new Map([['p', { id: 'p', parentId: 'q' }], ['q', { id: 'q', parentId: 'p' }]]);
  assert.deepEqual(chainOf('p', cyclic).map((s) => s.id), ['q', 'p']);
});

test('markdown: HTML stays text, GFM blocks are parsed, blank lines and definitions are dropped', () => {
  const tokens = parseMarkdown('x <script>alert(1)</script> **b** `<i>` ~~d~~\n\n[r]: https://x.y\n\n- [x] done\n  - nested\n\n| a | b |\n|:--|--:|\n| 1 | `x\\|y` |');
  assert.deepEqual(tokens.map((t) => t.type), ['paragraph', 'list', 'table']);
  const p = tokens[0] as Token & { tokens: Token[] };
  assert.deepEqual(p.tokens.map((t) => [t.type, 'text' in t ? t.text : '']), [['text', 'x '], ['html', '<script>'], ['text', 'alert(1)'], ['html', '</script>'], ['text', ' '], ['strong', 'b'], ['text', ' '], ['codespan', '<i>'], ['text', ' '], ['del', 'd']]);
  const item = (tokens[1] as Token & { items: { task: boolean; checked: boolean; tokens: Token[] }[] }).items[0]!;
  assert.equal(item.task && item.checked, true);
  assert.deepEqual(item.tokens.map((t) => t.type), ['checkbox', 'text', 'list']);
  const table = tokens[2] as Token & { align: unknown[]; rows: { text: string }[][] };
  assert.deepEqual(table.align, ['left', 'right']);
  assert.deepEqual(table.rows.map((r) => r.map((c) => c.text)), [['1', '`x|y`']]);
  assert.deepEqual(parseMarkdown('<script>\nalert(1)\n</script>').map((t) => t.type), ['html']);
  assert.deepEqual(parseMarkdown('```\nopen fence\nstill code').map((t) => [t.type, 'text' in t ? t.text : '']), [['code', 'open fence\nstill code']]);
});

test('character references in text are decoded without parsing HTML', () => {
  assert.equal(decodeEntities('Tom &amp; Jerry&nbsp;&mdash; &#8212; &#x2014; &lt;b&gt;'), 'Tom & Jerry\u00a0— — — <b>');
  assert.equal(decodeEntities('&unknown; &#0; &#xD800; &#99999999; & ;'), '&unknown; \ufffd \ufffd &#99999999; & ;');
  assert.equal(decodeEntities('no refs'), 'no refs');
});

test('a growing reply parses to the same tokens as a full parse at every length', () => {
  const texts = [
    'Intro **bold**\nStats:\n| a | b |\n|---|--:|\n| 1 | 2 |\n\n```js\nconst a = 1;\n\nconst b = 2;\n    ```\nstill code\n```\n\n- one\n\n- two, loose\n\n  more of two\n\n> q\n\nlazy\n\n1. x\n2. y\n\nTitle\n===\n\n    indented\n\n    code\n\n<pre>\n\nkept\n</pre>\n\nend ~~x~~',
    'a [link][r]\n\nmore\n\n[r]: https://x.y\n\ntail',
  ];
  for (const text of texts) {
    let prefix: MarkdownPrefix | null = null;
    for (let n = 0; n <= text.length; n++) {
      const parsed = parseGrowing(text.slice(0, n), prefix);
      assert.deepEqual(parsed.tokens, parseMarkdown(text.slice(0, n)), `at length ${n}`);
      prefix = parsed.prefix;
    }
  }
  const prefix = parseGrowing(texts[0]!, null).prefix;
  assert.ok(prefix.prefix.length > texts[0]!.length / 2 && prefix.tokens.length > 4, 'complete blocks are kept');
});

test('tool results: raster images with base64 data become data: URLs; the rest is dropped', () => {
  const png = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
  assert.deepEqual(resultImages({ content: [{ type: 'text', text: 'Read image file' }, png] }), ['data:image/png;base64,iVBORw0KGgo=']);
  for (const bad of [{ ...png, mimeType: 'image/svg+xml' }, { ...png, mimeType: 'text/html' }, { ...png, data: 'a,b' }, { ...png, data: 'x" onerror="y' }, { ...png, data: '' }, { ...png, type: 'text' }, null]) {
    assert.deepEqual(resultImages({ content: [bad] }), [], JSON.stringify(bad));
  }
  assert.deepEqual(resultImages('text'), []);
  assert.deepEqual(resultImages({ content: [{ ...png, data: 'iVBORw0K\r\nGgo=' }] }), ['data:image/png;base64,iVBORw0KGgo='], 'MIME line breaks');
  const t = applyEvents(emptyTranscript(), [
    [{ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'read', args: { path: 'shot.png' } } as PiEvent, 0],
    [{ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'read', result: { content: [{ type: 'text', text: 'Read image file [image/png]' }, png] }, isError: false } as PiEvent, 10],
  ]);
  const tool = t.items.find((i) => i.kind === 'tool');
  assert.ok(tool && tool.kind === 'tool');
  assert.deepEqual([tool.output, tool.images], ['Read image file [image/png]', ['data:image/png;base64,iVBORw0KGgo=']]);
});

test('folding a batch of events equals folding them one by one, with one new item array', () => {
  const events = fixture.events.map((e, i) => [e, 1000 + i * 10] as const);
  const batched = applyEvents(emptyTranscript(), events);
  assert.deepEqual(batched, replay(fixture.events));
  const start = emptyTranscript();
  assert.equal(applyEvents(start, [[{ type: 'turn_start' }, 0], [{ type: 'unknown', record: { type: 'future_event' } }, 0]]), start, 'events that change nothing keep the transcript');
});

test('composer tokens: triggers, "@" folders, mentions and slash commands', () => {
  assert.deepEqual(tokenAt('fix @src/ma', 11), { token: '@src/ma', start: 4 });
  assert.equal(tokenAt('fix ', 4), null);
  const triggers = [{ prefix: '/' }, { prefix: '@' }];
  assert.equal(matchTrigger({ token: '/com', start: 0 }, triggers)?.query, 'com');
  assert.equal(matchTrigger({ token: '/com', start: 3 }, triggers)?.query, 'com');
  assert.equal(matchTrigger({ token: '@', start: 5 }, triggers)?.query, '');
  assert.equal(parentOf('src/a/b.ts'), 'src/a/');
  assert.equal(parentOf('src/'), '');
  assert.equal(baseName('src/a/'), 'a/');
  assert.deepEqual(splitQuery('src/ma'), { dir: 'src/', rest: 'ma' });
  const entries = ['README.md', 'src/', 'src/main.ts', 'src/lib/', 'src/lib/x.ts', 'docs/'].map((p) => ({ path: p }));
  assert.deepEqual(visibleEntries(entries, '', 10).map((e) => e.path), ['README.md', 'src/', 'docs/']);
  assert.deepEqual(visibleEntries(entries, 'src/', 10).map((e) => e.path), ['src/main.ts', 'src/lib/']);
  assert.deepEqual(visibleEntries(entries, 'src/l', 10).map((e) => e.path), ['src/lib/']);
  assert.deepEqual(mentionedPaths('see @src/main.ts, and @docs/ plus @nope', new Set(['src/main.ts', 'docs/'])), ['src/main.ts', 'docs/']);
  assert.deepEqual(mentionedPaths('see @docs/My File.md, (not @docs/My) and mail@docs/My @docs/My File.mdx', new Set(['docs/My', 'docs/My File.md'])), ['docs/My File.md', 'docs/My'], 'paths with spaces, the longest one that fits');
  assert.deepEqual(mentionedPaths('see @docs/a.ts and @docs/My File.mdx', new Set(['docs/', 'docs/My File.md'])), [], 'only a whole path counts');
  const plain = (text: string, ...picked: string[]) => withPlainMentions(text, mentionedPaths(text, new Set(picked)));
  assert.equal(plain('@src/main.ts: see @docs/, @src/main.ts and @nope, me@src/main.ts', 'src/main.ts', 'docs/'), 'src/main.ts: see docs/, src/main.ts and @nope, me@src/main.ts', 'only picked paths lose the "@"');
  assert.equal(plain('fix @@types/a.ts', '@types/a.ts'), 'fix @types/a.ts', 'an "@" of the name itself stays');
  assert.equal(plain('see @docs/My File.md, @docs/My', 'docs/My', 'docs/My File.md'), 'see "docs/My File.md", docs/My', 'a path with spaces is quoted');
  assert.equal(plain('see @a @b.md now', 'a @b.md', 'b.md'), 'see "a @b.md" now', 'no mention inside a path');
  assert.deepEqual(tokenAt('fix @my dir/ma', 14, ['my dir/']), { token: '@my dir/ma', start: 4 }, 'a picked folder with a space is browsed further');
  assert.deepEqual(tokenAt('fix @my dir/a.md now', 20, ['my dir/', 'my dir/a.md']), { token: 'now', start: 17 });
  assert.deepEqual(slashCommand('/compact keep tests'), { name: '/compact', args: 'keep tests' });
  assert.equal(slashCommand('/'), null);
  assert.equal(slashCommand('use /tmp'), null);
});

test('diffs: unified patches, line diffs and folding', () => {
  const lines = parsePatch('--- a\n+++ a\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n');
  assert.deepEqual(lines.map((l) => l.kind), ['hunk', 'ctx', 'del', 'add']);
  assert.deepEqual(diffStats(lines), { add: 1, del: 1 });
  assert.deepEqual(parsePatch('--- a.sql\n+++ a.sql\n@@ -1 +1 @@\n--- comment\n+++ x\n').slice(1), [{ kind: 'del', text: '-- comment' }, { kind: 'add', text: '++ x' }], 'headers end at the first hunk');
  const d = lineDiff('a\nb\nc\n', 'a\nB\nc\nd\n');
  assert.deepEqual(d.map((l) => `${l.kind}:${l.text}`), ['ctx:a', 'del:b', 'add:B', 'ctx:c', 'add:d']);
  assert.deepEqual(lineDiff(null, 'x\ny').map((l) => l.kind), ['add', 'add']);
  const long = lineDiff(Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n'), Array.from({ length: 20 }, (_, i) => (i === 10 ? 'X' : `l${i}`)).join('\n'));
  assert.deepEqual(foldContext(long, 1).map((l) => l.kind), ['hunk', 'ctx', 'del', 'add', 'ctx', 'hunk']);
});

test('hunks carry line numbers and mark what changed in a line', () => {
  const old = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  const now = [...old];
  now[4] = 'line five';
  now.splice(20, 0, 'new');
  const hunks = toHunks(lineDiff(old.join('\n'), now.join('\n')));
  assert.deepEqual(hunks.map((h) => [h.oldStart, h.newStart, h.lines.length]), [[2, 2, 8], [18, 18, 7]]);
  const [first, second] = hunks.map(numberLines);
  assert.deepEqual(first!.filter((l) => l.kind !== 'ctx').map((l) => [l.kind, l.no, l.marks.map((m) => l.text.slice(...m)).join()]), [['del', 5, '5'], ['add', 5, 'five']]);
  assert.deepEqual(second!.map((l) => [l.kind, l.no]).slice(2, 5), [['ctx', 20], ['add', 21], ['ctx', 22]]);
  assert.deepEqual(toHunks(lineDiff('a\n', 'a\n')), []);
  const words = (a: string, b: string) => numberLines(toHunks(lineDiff(a, b))[0]!).map((l) => l.marks.map((m) => l.text.slice(...m)));
  assert.deepEqual(words('  browser: BrowserApi;', '  ide: IdeAPI;'), [['browser', 'BrowserApi'], ['ide', 'IdeAPI']]);
  assert.deepEqual(words('completely', 'other words'), [[], []], 'different lines are not an edit of one');
});

test('review comments become one message, in file and line order', () => {
  const line = (kind: 'add' | 'del', no: number, text: string) => ({ kind, no, text });
  const comments = [
    { id: 1, path: 'b.ts', line: line('add', 7, 'x = 1'), text: 'why?', commit: null },
    { id: 2, path: 'a.ts', line: line('del', 12, 'gone()'), text: 'keep', commit: 'abcdef0123' },
    { id: 3, path: 'a.ts', line: null, text: 'split this file', commit: null },
  ];
  assert.equal(reviewMessage('Notes:', comments), 'Notes:\n\na.ts\nsplit this file\n\na.ts:12 (deleted line) @ abcdef0\n> gone()\nkeep\n\nb.ts:7\n> x = 1\nwhy?');
  assert.equal(isSameLine(comments[0]!.line, line('add', 7, 'x = 1')), true);
  assert.equal(isSameLine(comments[0]!.line, line('del', 7, 'x = 1')), false);
});

test('a refresh keeps the objects of files that did not change', () => {
  const set = (texts: string[]) => ({ target: { scope: 'session' as const }, result: { ok: true as const, value: { scope: 'session' as const, base: null, commit: null, omitted: 0, files: texts.map((t, i) => ({ id: `${i}`, path: `${i}`, add: 1, del: 0, hunks: toHunks(lineDiff(null, t)) }) as never) } } });
  const files = (s: ReturnType<typeof reconcile>) => (s.result.ok ? s.result.value.files : []);
  const first = set(['a', 'b']);
  assert.equal(reconcile(first, set(['a', 'b'])), first, 'nothing to draw');
  const second = reconcile(first, set(['a', 'c']));
  assert.deepEqual(files(second).map((f, i) => f === files(first)[i]), [true, false]);
  assert.equal(files(reconcile(first, set(['a']))).length, 1);
  const [a, b] = files(set(['a', 'b']));
  assert.deepEqual([files(first)[0]!, b!, { ...a!, hunks: [] }].map((f) => isSameChange(a!, f)), [true, false, false], 'a viewed file is known in another answer until it changes');
  assert.notEqual(reconcile(first, { ...set(['a', 'b']), target: { scope: 'uncommitted' } }), first);
  assert.deepEqual([{ no: 1, text: 'c' }, { no: 2, text: 'c' }].map((l) => isInDiff(files(second), null, { path: '1', commit: null, line: { kind: 'add', ...l } })), [true, false]);
  assert.equal(isInDiff(files(second), null, { path: 'gone', commit: null, line: null }), false);
});

test('more lines around a hunk come from the new text, up to the next hunk', () => {
  const old = Array.from({ length: 40 }, (_, i) => `${i + 1}`);
  const now = old.with(9, 'ten').toSpliced(25, 0, 'new');
  const hunks = toHunks(lineDiff(old.join('\n'), now.join('\n')));
  assert.equal(fits(hunks, now), true);
  assert.equal(fits(hunks, old), false, 'another version of the file');
  assert.equal(fits(hunks, textLines(now.join('\r\n') + '\r\n')), true, 'git may leave out the \\r of a file on disk');
  assert.equal(fits(toHunks(lineDiff('a\r\n', 'b\r\n')), textLines('b\r\n')), true, 'or not');
  const [a, b] = widened(hunks, new Map([[0, { above: 50, below: 50 }], [1, { above: 5, below: 5 }]]), now);
  assert.deepEqual([a!.newStart, a!.oldStart, a!.lines.length], [1, 1, 23]);
  assert.deepEqual([b!.newStart, b!.lines[0]!.text, numberLines(b!).at(-1)!.no], [23, '23', 34], 'the lines between are shown once');
  assert.equal(b!.oldStart, 23);
  assert.deepEqual(runStarts({ hunks } as never).map((l) => [l.kind, l.no]), [['del', 10], ['add', 26]]);
});

test('code in a diff is colored by its language, over line ends too', () => {
  const show = (file: string, lines: string[]) => {
    let open: Open = null;
    return lines.map((line) => {
      const r = tokenize(line, languageOf(file)!, open);
      open = r.open;
      return r.tokens.map((t) => (t.kind ? `${t.kind}<${t.text}>` : t.text)).join('');
    });
  };
  assert.deepEqual(show('a.ts', ['  dir: (x: Foo) => `a', '// b`; go(5_000) // c']), ['  prop<dir>: (prop<x>: type<Foo>) => str<`a>', 'str<// b`>; fn<go>(num<5_000>) com<// c>']);
  assert.deepEqual(show('a.css', ['/* x', '*/ .a { color: red }']), ['com</* x>', 'com<*/> kw<.a> { prop<color>: red }']);
  assert.deepEqual(show('a.sh', ['x=a#b # "c"']), ['x=a#b com<# "c">']);
  assert.equal(languageOf('LICENSE'), null);
  assert.deepEqual(pieces([{ text: 'abc', kind: 'kw' }, { text: 'def', kind: null }], [[1, 4]]).map((p) => `${p.text}${p.marked ? '!' : ''}`), ['a', 'bc!', 'd!', 'ef']);
});

test('the search goes through the lines of the diffs', () => {
  const file = (path: string, before: string, after: string) => ({ path, hunks: toHunks(lineDiff(before, after)) }) as never;
  const files = [file('a.ts', 'index.ts Index\n', 'reindex a.b\n'), file('b.ts', '', 'индекс index_1 a+b\n')];
  const q = { text: '', matchCase: false, wholeWord: false, regex: false };
  const found = (query: Partial<typeof q>) => findIn(files, pattern({ ...q, ...query })!).map((m) => `${m.file.path}:${m.line.kind}:${m.line.no}:${m.line.text.slice(m.from, m.to)}`);
  assert.deepEqual(found({ text: 'index' }), ['a.ts:del:1:index', 'a.ts:del:1:Index', 'a.ts:add:1:index', 'b.ts:add:1:index']);
  assert.deepEqual(found({ text: 'index', matchCase: true, wholeWord: true }), ['a.ts:del:1:index']);
  assert.deepEqual(found({ text: 'ИНДЕКС', wholeWord: true }), ['b.ts:add:1:индекс']);
  assert.deepEqual(found({ text: 'a.b' }), ['a.ts:add:1:a.b'], 'a dot is a dot');
  assert.deepEqual(found({ text: 'a.b', regex: true }), ['a.ts:add:1:a.b', 'b.ts:add:1:a+b']);
  assert.deepEqual(found({ text: 'x*', regex: true }), ['a.ts:del:1:x', 'a.ts:del:1:x', 'a.ts:add:1:x', 'b.ts:add:1:x'], 'empty matches are none');
  assert.deepEqual([pattern(q), pattern({ ...q, text: '(', regex: true })], [null, null]);
});

test('long diffs stay closed at first', () => {
  const file = (id: string, n: number) => ({ id, hunks: toHunks(lineDiff(null, 'x\n'.repeat(n))) }) as never;
  assert.deepEqual([...openAtFirst([file('a', 401), file('b', 10), ...Array.from({ length: 6 }, (_, i) => file(`c${i}`, 390))])], ['b', 'c0', 'c1', 'c2', 'c3', 'c4']);
  assert.deepEqual([...openAtFirst([file('a', 401), file('b', 401)], new Set(['a']))], ['a'], 'one that grew stays open');
});

test('formatting of tokens, sizes, durations and sidebar times', () => {
  assert.equal(fmtK(950), '950');
  assert.equal(fmtK(8800), '8.8k');
  assert.equal(fmtK(128000), '128k');
  assert.equal(fmtSize(1536, 'ru'), '1.5 КБ');
  assert.equal(fmtDuration(400, 'ru'), '0,4 с');
  assert.equal(fmtDuration(400, 'en'), '0.4s');
  assert.equal(fmtDuration(15, 'ru'), '<0,1 с', 'fast tools do not read as 0,0 с');
  assert.equal(fmtDuration(null, 'ru'), '', 'unknown durations show nothing');
  assert.equal(fmtDuration(undefined, 'en'), '');
  assert.equal(fmtDuration(Number.NaN, 'en'), '');
  assert.equal(fmtDuration(119_600, 'ru'), '2 мин 0 с', 'seconds round before minutes split off');
  assert.equal(fmtDuration(59_700, 'en'), '1m 0s');
  const now = Date.parse('2026-11-28T12:00:00');
  assert.equal(fmtWhen(new Date(now - 20_000).toISOString(), now, 'ru'), 'сейчас');
  assert.equal(fmtWhen(new Date(now - 5 * 60_000).toISOString(), now, 'en'), '5m');
  assert.equal(fmtWhen(new Date(now - 2 * 3_600_000).toISOString(), now, 'ru'), '2 ч');
  assert.equal(fmtWhen(new Date(now - 24 * 3_600_000).toISOString(), now, 'ru'), 'вчера');
});

test('message times: relative with plurals, and the full local time', () => {
  const now = new Date(2026, 11, 16, 17, 33).getTime();
  const min = 60_000;
  const en: Array<[number, string]> = [[-5000, 'just now'], [59_999, 'just now'], [min, '1 minute ago'], [59 * min, '59 minutes ago'], [60 * min, '1 hour ago'], [1440 * min, '1 day ago'], [45 * 1440 * min, '1 month ago'], [800 * 1440 * min, '2 years ago']];
  for (const [age, text] of en) assert.equal(fmtAgo(now - age, now, 'en'), text);
  assert.equal(fmtAgo(now, now, 'ru'), 'только что');
  assert.equal(fmtAgo(now - min, now, 'ru'), '1 минуту назад');
  assert.equal(fmtAgo(now - 5 * min, now, 'ru'), '5 минут назад');
  assert.equal(fmtFullTime(now, 'en'), '16 December 2026, 5:33pm');
  assert.equal(fmtFullTime(now, 'ru'), '16 декабря 2026, 17:33');
  assert.equal(fmtFullTime(new Date(2026, 0, 2, 0, 5).getTime(), 'en'), '2 January 2026, 12:05am');
  assert.equal(fmtFullTime(new Date(2026, 0, 2, 12, 0).getTime(), 'en'), '2 January 2026, 12:00pm');
});

test('every error code has Russian and English text', () => {
  const codes = Object.keys(ERROR_TEXT) as AppErrorCode[];
  assert.ok(codes.length >= 19);
  for (const code of codes) {
    const { title, hint } = ERROR_TEXT[code];
    for (const v of [title, ...(hint ? [hint] : [])]) {
      assert.ok(v.ru.trim() && v.en.trim(), `${code} has both texts`);
      assert.match(v.ru, /[а-яё]/i, `${code} ru is Russian`);
      assert.doesNotMatch(v.en, /[а-яё]/i, `${code} en is English`);
    }
  }
  assert.equal(errorText({ code: 'no-api-key', message: '' }).action, 'open-keys');
  locale.value = 'en';
  assert.equal(locale.value, 'en');
});

test('a refused setting says what it must be, without the name of an argument', async () => {
  const handlers = createHandlers({ settings: { updateAgent: () => assert.fail('saved') } } as never);
  const refused = async (patch: Record<string, unknown>) => {
    const r = await dispatch(handlers['agentSettings.set'], patch);
    assert.ok(!r.ok, JSON.stringify(patch));
    return refusedValue(r.error);
  };
  for (const maxRetries of [NaN, -5, 51, 1.5]) {
    const why = await refused({ maxRetries });
    assert.match(why!.ru, /^нужно целое число от 0 до 50\./);
    assert.match(why!.en, /^enter a whole number from 0 to 50\./);
  }
  assert.match((await refused({ shellPath: '/no/such/shell' }))!.en, /full path of an executable file/);
  assert.equal(refusedValue({ code: 'github-login', message: '' }), null);
});

test('a model or an effort set again to what it was leaves no line', () => {
  const user = (id: string) => ({ type: 'message', id, message: { role: 'user', content: 'hi' } });
  const level = (id: string, thinkingLevel: string) => ({ type: 'thinking_level_change', id, thinkingLevel });
  const model = (id: string, modelId: string) => ({ type: 'model_change', id, provider: 'p', modelId });
  const entries = [model('a', 'm'), level('b', 'low'), user('c'), model('d', 'm'), level('e', 'low'), user('f'), model('g', 'n'), level('h', 'high')]
    .map((e, i, all) => ({ ...e, parentId: all[i - 1]?.id ?? null, timestamp: '2026-12-16T17:33:00.000Z' })) as unknown as SessionEntry[];
  assert.deepEqual(fromEntries(entries, 'h').items.flatMap((i) => (i.kind === 'notice' ? [i.data['model'] ?? i.data['level']] : [])), ['n', 'high']);
});

test('the chat keeps one line about MCP servers that do not work', () => {
  const failed = (name: string): PiEvent => ({ type: 'extension_ui_request', id: name, method: 'notify', message: `MCP servers need attention:\n  ${name}: failed: x`, notifyType: 'warning' }) as unknown as PiEvent;
  let t = applyEvent(emptyTranscript(), failed('one'), 1);
  t = applyEvent(t, { type: 'extension_ui_request', id: 'n', method: 'notify', message: 'another note' } as unknown as PiEvent, 2);
  t = { ...t, replyAt: 2 };
  t = applyEvent(t, failed('two'), 3);
  assert.deepEqual(t.items.map((i) => (i.kind === 'notice' ? String(i.data['message']).split('\n').at(-1) : i.kind)), ['another note', '  two: failed: x']);
  assert.equal(t.replyAt, 1, 'the reply still begins after the note');
});

const pickerModel = (provider: string, id: string, name: string): ModelInfo => ({
  ref: `${provider}/${id}`, id, name, provider, api: 'openai-completions', reasoning: false, effortLevels: ['off'], defaultEffort: null,
  contextWindow: 1, maxTokens: 1, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, free: false,
});

test('model picker: groups by provider in PROVIDERS order, only providers with a key, search by name or id', () => {
  const m = pickerModel;
  const models = [m('openrouter', 'z/glm', 'Z: GLM'), m('opencode-go', 'kimi', 'Kimi K3'), m('openrouter', 'a/kimi', 'A: Kimi'), m('zai', 'glm-5.3', 'GLM-5.3')];
  const names = (groups: ReturnType<typeof modelGroups>) => groups.map((g) => `${g.key}:${g.models.map((x) => x.id).join(',')}`);
  assert.deepEqual(names(modelGroups(models, { keyed: new Set(['openrouter', 'opencode-go']), query: '' })), ['opencode-go:kimi', 'openrouter:a/kimi,z/glm']);
  assert.deepEqual(names(modelGroups(models, { keyed: new Set(['openrouter']), query: '' })), ['openrouter:a/kimi,z/glm'], 'only providers with a key, also when the current model is elsewhere');
  assert.deepEqual(names(modelGroups(models, { keyed: new Set(), query: '' })), [], 'no keys: no models');
  assert.deepEqual(names(modelGroups(models, { keyed: new Set(['openrouter']), query: 'Z glm' })), ['openrouter:z/glm'], 'every word must match');
});

test('favorites: uses per day in a 30-day rolling window, most used first, only offered models', () => {
  const m = pickerModel;
  const models = [m('opencode-go', 'a', 'Alpha'), m('opencode-go', 'b', 'Beta'), m('zai', 'c', 'Gamma'), m('opencode-go', 'd', 'Delta')];
  const lookup = (ref: string) => models.find((x) => x.ref === ref);
  const day = 86_400_000;
  const now = new Date(2026, 10, 28, 12).getTime();
  const all = { keyed: new Set(['opencode-go', 'zai', 'p']), query: '' };
  const ids = (list: ModelInfo[]) => list.map((x) => x.id);
  assert.deepEqual(favoriteModels({}, lookup, now, all), [], 'nothing used: no favorites');

  let usage: ModelUsage = {};
  usage = recordUse(usage, 'opencode-go/b', now - 29 * day);
  usage = recordUse(usage, 'opencode-go/a', now);
  usage = recordUse(usage, 'opencode-go/b', now);
  usage = recordUse(usage, 'zai/c', now - 30 * day);
  usage = recordUse(usage, 'gone/x', now);
  assert.deepEqual(ids(favoriteModels(usage, lookup, now, all)), ['b', 'a'], 'b twice (29 days ago counts), a once; c is outside the window; unknown refs skipped');
  assert.deepEqual(ids(favoriteModels(usage, lookup, now + day, all)), ['a', 'b'], 'a day later the oldest use of b drops out: tie by name');
  assert.deepEqual(ids(favoriteModels(usage, lookup, now, { ...all, query: 'alp' })), ['a'], 'the search narrows favorites too');
  assert.deepEqual(ids(favoriteModels(usage, lookup, now, { ...all, keyed: new Set(['zai']) })), [], 'providers without a key are not offered');
  assert.deepEqual(ids(favoriteModels(usage, lookup, now, { ...all, keyed: new Set() })), [], 'no keys: no favorites');
  assert.deepEqual(Object.keys(recordUse(usage, 'opencode-go/a', now + 40 * day)), ['opencode-go/a'], 'recording drops days and models outside the window');

  const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => m('p', id, id));
  const many: ModelUsage = Object.fromEntries(six.map((x, i) => [x.ref, { '2026-11-28': i + 1 }]));
  assert.deepEqual(ids(favoriteModels(many, (ref) => six.find((x) => x.ref === ref), now, all)), ['f', 'e', 'd', 'c', 'b'].slice(0, FAVORITES_LIMIT));
  assert.deepEqual(loadUsage({ 'p/a': { '2026-11-28': 'x', bad: 1 }, 'p/b': [1], 'p/c': null, 'p/d': { '2026-11-28': 2, '2025-01-01': 3 } }, now), { 'p/d': { '2026-11-28': 2 } }, 'malformed and old entries are dropped on load');
});

test('extension messages: shown when display is set, from entries and live', () => {
  const base = { parentId: null, timestamp: '2026-11-28T00:00:00.000Z' };
  const entries = [
    { ...base, id: 'a', type: 'custom_message', customType: 'nc-subagent-result', content: 'reply', display: true, details: { id: 'sa-1' } },
    { ...base, parentId: 'a', id: 'b', type: 'custom_message', customType: 'hidden', content: 'x', display: false },
  ] as SessionEntry[];
  const items = fromEntries(entries, 'b').items;
  assert.deepEqual(items.map((i) => i.kind === 'custom' && [i.customType, i.text, i.details]), [['nc-subagent-result', 'reply', { id: 'sa-1' }]]);
  const live = applyEvent(emptyTranscript(), { type: 'message_end', message: { role: 'custom', customType: 'nc-subagent-result', content: [{ type: 'text', text: 'done' }], display: true } } as PiEvent, 0);
  assert.equal(live.items.length, 1);
  assert.equal(live.items[0]!.kind === 'custom' && live.items[0]!.text, 'done');
  assert.equal(applyEvent(emptyTranscript(), { type: 'message_end', message: { role: 'custom', customType: 'x', content: 'y', display: false } } as PiEvent, 0).items.length, 0);
});

test('unread: marking, reading and pruning return the same map when nothing changes', () => {
  const none: Unread = new Map();
  const a = markUnread(none, 'a', 5);
  assert.deepEqual([...a], [['a', 5]]);
  assert.equal(markUnread(a, 'a', 9), a, 'the first unseen turn tells where the new messages start');
  assert.equal(markRead(a, 'b'), a);
  assert.equal(markRead(a, null), a);
  assert.deepEqual([...markRead(a, 'a')], []);
  const ab = markUnread(a, 'b', 6);
  assert.equal(pruneUnread(ab, new Set(['a', 'b', 'c'])), ab);
  assert.deepEqual([...pruneUnread(ab, new Set(['b']))], [['b', 6]]);
  assert.deepEqual([...loadUnread(JSON.parse(JSON.stringify([...ab])))], [...ab]);
  assert.deepEqual([...loadUnread(JSON.parse(JSON.stringify([...loadUnread(['old'])]))).keys()], ['old'], 'ids stored by older versions');
  assert.equal(loadUnread({ a: 1 }).size, 0);
});

test('the "New" line: what the agent made after the user left, by position in a running turn and by time once saved', () => {
  const live = replay(fixture.events);
  assert.equal(firstNew(live.items, 0), live.items[1]!.id, 'not the user\'s own message');
  assert.equal(firstNew(live.items, live.items.length), null);
  assert.equal(seenItems(live.items), live.items.length);
  const text: Item = { kind: 'text', id: 'l:y', entryId: null, at: 0, text: 'half', streaming: true };
  assert.equal(seenItems([...live.items, text]), live.items.length, 'a reply that is still being written goes on unseen');

  const log = fixture.entries;
  const saved = fromEntries(log.entries, log.leafId);
  const replies = log.entries.filter((e) => e.type === 'message' && (e as { message: { role: string } }).message.role === 'assistant');
  const before = Date.parse(replies.at(-1)!.timestamp) - 1;
  assert.equal(firstNewSince(saved.items, log, before), saved.items.at(-1)!.id);
  assert.equal(firstNewSince(saved.items, log, Infinity), null);
  assert.equal(firstNewSince(saved.items, log, 0), saved.items[1]!.id);
  const failed = { entries: [reply('a', null, {}), { ...reply('b', 'a', { content: [], stopReason: 'error', errorMessage: 'x' }), timestamp: '2026-12-17T11:00:00.000Z' }] as SessionEntry[], leafId: 'b' };
  assert.equal(firstNewSince(fromEntries(failed.entries, 'b').items, failed, Date.parse('2026-12-17T10:30:00.000Z')), 'e:b:end', 'a reply that is only an error');
});

const usageOf = (input: number, cacheRead: number): Usage => ({ input, output: 1, cacheRead, cacheWrite: 0, totalTokens: input + cacheRead + 1, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const reply = (id: string, parentId: string | null, message: object): SessionEntry => ({ type: 'message', id, parentId, timestamp: '2026-12-17T10:00:00.000Z', message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: id }], ...message } }) as SessionEntry;

test('a session opened in the middle of a turn shows the calls of its last message as running', () => {
  const call = (id: string) => ({ stopReason: 'toolUse', content: [{ type: 'toolCall', id, name: 'bash', arguments: {} }] });
  const entries = [reply('a', null, call('c1')), reply('b', 'a', call('c2'))];
  assert.deepEqual(shape(fromEntries(entries, 'b', undefined, true).items), ['tool:bash:cancelled', 'tool:bash:running']);
  assert.deepEqual(shape(fromEntries(entries, 'b').items), ['tool:bash:cancelled', 'tool:bash:cancelled']);
  const failed = [reply('a', null, { ...call('c1'), stopReason: 'error' })];
  assert.deepEqual(shape(fromEntries(failed, 'a', undefined, true).items), [], 'a failed reply runs nothing, and another try follows');
  assert.equal(shape(fromEntries(failed, 'a').items)[0], 'tool:bash:cancelled');
});

test('a tool call is there from its first piece, even when the provider names it later; a failed reply ends its calls', () => {
  const update = (assistantMessageEvent: object) => ({ type: 'message_update', assistantMessageEvent }) as PiEvent;
  const start = [{ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } } as PiEvent, update({ type: 'toolcall_start', contentIndex: 0, id: '', toolName: '' }), update({ type: 'toolcall_delta', contentIndex: 0, delta: '{"command":"ls' })];
  const writing = applyEvents(emptyTranscript(), start.map((e) => [e, 0]));
  assert.deepEqual(writing.items.map((i) => i.kind === 'tool' && [i.status, i.args]), [['pending', { command: 'ls' }]]);
  const named = replay([update({ type: 'toolcall_end', contentIndex: 0, toolCall: { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls' } } }), { type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: {} }], writing);
  assert.deepEqual(named.items.map((i) => i.kind === 'tool' && [i.id, i.name, i.status]), [['t:c1', 'bash', 'running']], 'the same row, not a second one');
  const failed = applyEvent(writing, { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'x' } }, 0);
  assert.deepEqual(shape(failed.items), ['tool::cancelled', 'error']);
  assert.equal(failed.streaming, true, 'a retry may follow');
});

test('a request that lost the prompt cache is noted, live and from entries; a compaction starts anew', () => {
  const entries = [reply('a', null, { usage: usageOf(20_000, 0) }), reply('b', 'a', { usage: usageOf(100, 20_000) }), reply('c', 'b', { usage: usageOf(21_000, 500) })];
  const lost = (t: Transcript) => t.items.flatMap((i, at) => (i.kind === 'notice' && i.code === 'cache-lost' ? [[at, i.data['tokens']]] : []));
  const saved = fromEntries(entries, 'c');
  assert.deepEqual(lost(saved), [[3, 19_600]]);
  assert.equal(fromEntries(entries, 'c').items[3], saved.items[3], 'a rebuild keeps the item');
  const ends = entries.map((e): PiEvent => ({ type: 'message_end', message: (e as { message: AssistantMessage }).message }));
  assert.deepEqual(lost(replay(ends)), [[3, 19_600]]);
  const never = [reply('a', null, { usage: usageOf(20_000, 0) }), reply('b', 'a', { usage: usageOf(20_100, 0) })];
  assert.deepEqual(lost(fromEntries(never, 'b')), [], 'a provider that reports no cache at all');
  const compacted = [...entries.slice(0, 2), { type: 'compaction', id: 'x', parentId: 'b', timestamp: '', summary: '', firstKeptEntryId: 'b', tokensBefore: 1 } as SessionEntry, reply('c', 'x', { usage: usageOf(21_000, 0) })];
  assert.deepEqual(lost(fromEntries(compacted, 'c')), []);
});

test('every activity has Russian and English text', () => {
  const all: Array<Activity | null> = [null, ...(['waiting', 'thinking', 'writing', 'calling', 'running', 'compacting', 'retrying'] as const).map((kind) => ({ kind, since: 0, tool: kind === 'calling' ? 'edit' : 'bash', attempt: 1, maxAttempts: 3 })), { kind: 'prefill', since: 0 }, { kind: 'prefill', since: 0, progress: { total: 120_000 } }, { kind: 'prefill', since: 0, progress: { total: 120_000, cache: 0, processed: 45_000 }, reread: true }];
  const was = locale.value;
  try {
    for (const [lang, letters] of [['ru', /^[А-Я]/], ['en', /^[A-Z][a-z]/]] as const) {
      locale.value = lang;
      const texts = all.map((a) => activityText(a));
      for (const text of texts) assert.match(text, letters);
      assert.equal(new Set(texts).size, all.length);
    }
    assert.equal(activityText(all.at(-1)!), 'The cache was lost, the model rereads the whole chat: 45k of 120k tokens');
  } finally {
    locale.value = was;
  }
});

test('settings JSON: tokens join back into the text, problems have a line and column, models are added', () => {
  const text = '{\n  "models": { "m": { "maxTokens": 8192, "reasoning": true, "x": null } },\n  oops\n}';
  const tokens = jsonTokens(text);
  assert.equal(tokens.map((t) => t.text).join(''), text);
  assert.deepEqual(tokens.filter((t) => t.kind === 'key').map((t) => t.text), ['"models"', '"m"', '"maxTokens"', '"reasoning"', '"x"']);
  assert.deepEqual(tokens.filter((t) => t.kind === 'number' || t.kind === 'literal').map((t) => t.text), ['8192', 'true', 'null']);
  assert.deepEqual(tokens.filter((t) => t.kind === 'other').map((t) => t.text), ['oops']);
  assert.equal(jsonTokens('"open').map((t) => t.text).join(''), '"open', 'an unfinished string');
  const problem = jsonProblem(text);
  assert.equal(problem?.line, 3);
  assert.doesNotMatch(problem?.message ?? '', /position|line \d/, 'the place is given once, as line and column');
  assert.equal(jsonProblem('{"a": 1}'), null);
  assert.equal(jsonProblem('{"a": 1,}')?.line, 1);
  assert.equal(withModel('', 'qwen:7b'), '{\n  "models": {\n    "qwen:7b": {}\n  }\n}');
  assert.deepEqual(JSON.parse(withModel('{"compat": {}, "models": {"a": {"maxTokens": 1}}}', 'a')!), { compat: {}, models: { a: { maxTokens: 1 } } }, 'an existing model is kept');
  assert.equal(withModel('{', 'a'), null);
  assert.equal(withModel('[]', 'a'), null);
});

test('settings JSON: each line knows its key path, and models are removed', () => {
  const text = '{\n  "compat": { "maxTokensField": "max_tokens" },\n  "models": {\n    "a/b:1": {\n      "input": ["text"],\n      "cost": { "input": 1 }\n    }\n  }\n}';
  assert.deepEqual(linePaths(text), [null, ['compat'], ['models'], ['models', 'a/b:1'], ['models', 'a/b:1', 'input'], ['models', 'a/b:1', 'cost'], null, null, null]);
  assert.deepEqual(linePaths('{\n  "models": {\n    "x": { "maxTo'), [null, ['models'], ['models', 'x']], 'unfinished text');
  assert.deepEqual(JSON.parse(withoutModel('{"compat": {}, "models": {"a": {}, "b": {}}}', 'a')!), { compat: {}, models: { b: {} } });
  assert.equal(withoutModel('{"models": {"a": {}}}', 'a'), '', 'nothing left: empty');
  assert.equal(withoutModel('{', 'a'), null);
});

test('model settings hints: every model field has one in both languages, and they follow the path', () => {
  const was = locale.value;
  try {
    for (const lang of ['ru', 'en'] as const) {
      locale.value = lang;
      for (const field of MODEL_FIELDS) {
        const hint = fieldHint(['models', 'm', field], new Set());
        assert.ok(hint && tx(hint.short) && tx(hint.long), `${lang} ${field}`);
      }
    }
  } finally {
    locale.value = was;
  }
  const short = (path: string[], listed: string[] = []) => fieldHint(path, new Set(listed))?.short.en ?? null;
  assert.equal(short(['models', 'm']), 'new — joins the picker');
  assert.equal(short(['models', 'm'], ['m']), 'already in the model picker');
  assert.equal(short(['compat', 'maxTokensField']), short(['models', 'm', 'compat', 'maxTokensField']), 'the same flag, shared or per model');
  assert.ok(short(['models', 'm', 'thinkingLevelMap', 'high']));
  assert.equal(short(['models', 'm', 'nope']), null, 'unknown fields have none');
  assert.equal(short(['other']), null);
});

test('provider search: by name or id, else by its models, words split between both', () => {
  const m = pickerModel;
  const models = [m('openrouter', 'moonshotai/kimi-k3', 'MoonshotAI: Kimi K3'), m('openrouter', 'z/glm', 'Z: GLM')];
  const openrouter = { names: ['OpenRouter'], ids: ['openrouter'] };
  const ids = (r: ReturnType<typeof providerHit>) => [r.match, r.models.map((x) => x.id)];
  assert.deepEqual(ids(providerHit(openrouter, models, '')), [true, []], 'an empty search shows everything');
  assert.deepEqual(ids(providerHit(openrouter, models, 'open deepseek')), [false, []], 'every word must match');
  assert.deepEqual(ids(providerHit(openrouter, models, 'router')), [true, []], 'the provider itself: no model list');
  assert.deepEqual(ids(providerHit(openrouter, models, 'KIMI')), [true, ['moonshotai/kimi-k3']], 'by its models');
  assert.deepEqual(ids(providerHit(openrouter, models, 'openrouter glm')), [true, ['z/glm']], 'provider and model words together');
  assert.deepEqual(ids(providerHit(openrouter, models, 'gemini')), [false, []]);
});

test('a level the model lacks is shown as the one pi uses instead', () => {
  assert.equal(clampLevel(['low', 'high'], 'high'), 'high');
  assert.equal(clampLevel(['low', 'high'], 'medium'), 'high', 'the next higher one first');
  assert.equal(clampLevel(['off', 'low', 'medium'], 'max'), 'medium', 'else the next lower one');
  assert.equal(clampLevel([], 'high'), 'off');
});

test('a queued message stays out of the items until the model gets it, then takes its place there', () => {
  let t = applyEvent(emptyTranscript(), { type: 'agent_start' }, 0);
  t = applyEvent(t, { type: 'queue_update', steering: ['<file name="/p/a.txt">\nA\n</file>\nlook', 'and then'], followUp: [] }, 1);
  assert.deepEqual(t.queued.map((i) => [i.text, i.chips.map((c) => c.name)]), [['look', ['a.txt']], ['and then', []]]);
  assert.equal(t.items.length, 0);
  assert.equal(fromEntries([], null, t).queued, t.queued, 'a rebuild keeps the queue');
  t = applyEvents(t, [
    [{ type: 'queue_update', steering: [], followUp: ['and then'] }, 2],
    [{ type: 'message_start', message: { role: 'user', content: 'look' } }, 2],
  ]);
  assert.deepEqual(t.queued.map((i) => [i.raw, i.mode]), [['and then', 'followUp']]);
  assert.deepEqual(t.items.map((i) => i.kind === 'user' && i.text), ['look']);
});

test('process output reads as a terminal shows it; counts take the Russian plural', () => {
  assert.equal(terminalText('\u001b[32m✓ ok\u001b[0m\r\nbuild 10%\rbuild 100%\n\u001b]0;title\u0007done\u0008\n'), '✓ ok\nbuild 100%\ndone\n');
  assert.equal(terminalText('a\r\r\nb'), 'a\nb');
  assert.deepEqual([1, 2, 5, 11, 21, 22, 112].map((n) => ruCount(n, 'задача', 'задачи', 'задач')), ['1 задача', '2 задачи', '5 задач', '11 задач', '21 задача', '22 задачи', '112 задач']);
});

test('failed tries: only the last one stays, live and rebuilt; a refused key and an empty reply have words of their own', () => {
  const start = (n: number): PiEvent => ({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending', timestamp: n } as unknown as AssistantMessage });
  const failed = (n: number, errorMessage = 'socket closed') => ({ role: 'assistant', content: [{ type: 'text', text: `half ${n}` }], stopReason: 'error', errorMessage, timestamp: n }) as unknown as AssistantMessage;
  const end = (n: number, message = failed(n)): PiEvent => ({ type: 'message_end', message });
  const retry = { type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 1, errorMessage: 'x' } as PiEvent;
  const notice = { type: 'extension_ui_request', id: 'n', method: 'notify', message: 'MCP servers need attention', notifyType: 'warning' } as unknown as PiEvent;
  const user: PiEvent = { type: 'message_start', message: { role: 'user', content: 'go', timestamp: 1 } };
  const live = replay([user, start(1), end(1), notice, retry, start(2), end(2)]);
  const shown = (t: Transcript) => t.items.map((i) => (i.kind === 'text' ? i.text : i.kind === 'notice' ? i.code : i.kind));
  assert.deepEqual(shown(live), ['user', 'ext-notify', 'half 2', 'error']);

  const entry = (id: string, parentId: string | null, message: object) => ({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:00Z', message }) as unknown as SessionEntry;
  const saved = [entry('a', null, { role: 'user', content: 'go' }), entry('b', 'a', failed(1)), entry('c', 'b', failed(2))];
  assert.deepEqual(shown(fromEntries(saved, 'c', live)), ['user', 'ext-notify', 'half 2', 'error'], 'what only the live chat had stays');
  assert.deepEqual(shown(fromEntries(saved, 'c', undefined, true)), ['user'], 'while the agent works another try follows');
  assert.deepEqual(shown(fromEntries([...saved, entry('d', 'c', { role: 'user', content: 'again' }), entry('e', 'd', failed(3))], 'e')), ['user', 'half 2', 'error', 'user', 'half 3', 'error'], 'a try the user made stays');

  const code = (message: AssistantMessage) => { const last = replay([start(9), { type: 'message_end', message }]).items.at(-1)!; return last.kind === 'error' ? last.error.code : last.kind === 'notice' ? last.code : last.kind; };
  assert.equal(code(failed(1, '401: {"message":"bad key"}')), 'provider-auth');
  assert.equal(code(failed(1)), 'provider-error');
  assert.equal(code({ role: 'assistant', content: [], stopReason: 'stop', timestamp: 9 } as unknown as AssistantMessage), 'empty');
});

test('a failed try takes only its own items with it; a branch starts without what happened to its parent', () => {
  const entry = (id: string, parentId: string | null, rest: object) => ({ id, parentId, timestamp: '2026-01-01T00:00:00Z', ...rest }) as unknown as SessionEntry;
  const user = entry('a', null, { type: 'message', message: { role: 'user', content: 'go' } });
  const failed = entry('b', 'a', { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'half' }], stopReason: 'error', errorMessage: 'x', timestamp: 1 } });
  const answer = (parent: string) => entry('z', parent, { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop', timestamp: 2 } });
  const kinds = (t: Transcript) => t.items.map((i) => (i.kind === 'text' ? i.text : i.kind));
  const compaction = entry('c', 'b', { type: 'compaction', summary: 'S', tokensBefore: 1, firstKeptEntryId: 'a' });
  assert.deepEqual(kinds(fromEntries([user, failed, compaction, answer('c')], 'z')), ['user', 'compaction', 'done']);
  const result = entry('c', 'b', { type: 'custom_message', customType: 'nc-result', content: 'r', display: true });
  assert.deepEqual(kinds(fromEntries([user, failed, result, answer('c')], 'z')), ['user', 'half', 'error', 'custom', 'done'], 'a turn of its own follows');

  const ask = (id: string): PiEvent => ({ type: 'extension_ui_request', id, method: 'confirm', title: id }) as unknown as PiEvent;
  let live = replay([{ type: 'message_start', message: { role: 'user', content: 'go', timestamp: 1 } }, ask('answered'), ask('open')]);
  live = answerUi(live, 'answered', { confirmed: true });
  const rebuilt = fromEntries([user, answer('a')], 'z', live);
  assert.deepEqual(rebuilt.items.map((i) => (i.kind === 'ext-ui' ? i.request.id : i.kind)), ['user', 'answered', 'text']);
  assert.deepEqual(kinds(fromEntries([user], 'a', withoutLocal(rebuilt))), ['user']);
});
