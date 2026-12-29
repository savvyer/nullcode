/** The agent's steps as the chat shows them: calls a script made, groups, and what they did. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { locale } from '../src/renderer/i18n.ts';
import { failures, flatSteps, segments, stepsText, type Step } from '../src/renderer/logic/steps.ts';
import { applyEvents, emptyTranscript, fromEntries, toolItem, writtenLines, type Item, type ToolItem } from '../src/renderer/logic/transcript.ts';
import type { PiEvent, SessionEntry } from '../src/shared/pi-types.ts';

const none = () => false;
const call = (name: string, args: Record<string, unknown> = {}, extra: Partial<ToolItem> = {}): ToolItem => ({ ...toolItem(`${name}${JSON.stringify(args)}`, name, args), status: 'done', ...extra });
const text = (id: string): Item => ({ kind: 'text', id, entryId: null, at: null, text: 'x', streaming: false });

test('steps between messages make one group; a hidden tool neither shows nor splits it', () => {
  const items = [call('bash'), call('task_update'), call('read'), text('a'), call('edit')];
  const parts = segments(items, (name) => name === 'task_update');
  assert.deepEqual(parts.map((p) => (p.kind === 'item' ? p.key : [p.key, ...p.items.map((i) => (i as ToolItem).name)])), [['steps:0', 'bash', 'read'], 'a', ['steps:1', 'edit']]);
  const cache: Item = { kind: 'notice', id: 'n', code: 'cache-lost', tone: 'info', data: { tokens: 1 } };
  assert.deepEqual(segments([call('bash'), cache, call('read')], none).map((p) => p.key), ['n', 'steps:0'], 'a cache notice does not split the group');
});

test('what steps did: counted by kind, in both languages', () => {
  const steps: Step[] = [call('bash', { command: 'a' }), call('bash', { command: 'b' }), call('edit', { path: 'src/a.ts' }), call('write', { path: 'src/a.ts' }), call('read', { path: 'x' }), call('read', { path: 'y' }), call('web_search')];
  const was = locale.value;
  try {
    locale.value = 'en';
    assert.equal(stepsText(steps), 'Ran 2 commands, edited a.ts, read 2 files, searched the web');
    assert.equal(stepsText([]), '');
    assert.equal(stepsText(flatSteps([call('codemode', {}, { nested: [call('web_search')] })], none)), 'Searched the web', 'a script that called tools is those calls');
    assert.equal(stepsText([call('codemode')]), 'Ran a script');
    locale.value = 'ru';
    assert.equal(stepsText(steps), 'Выполнил 2 команды, изменил a.ts, прочитал 2 файла, искал в вебе');
  } finally {
    locale.value = was;
  }
});

test('a script shows only when its calls do not tell all', () => {
  const names = (script: Partial<ToolItem>) => flatSteps([call('codemode', {}, script)], none).map((i) => [(i as ToolItem).name, (i as ToolItem).output].join(':'));
  const seen = call('web_search', {}, { output: 'hits' });
  assert.deepEqual(names({ nested: [seen], output: 'x' }), ['web_search:hits']);
  assert.deepEqual(names({ nested: [seen], output: 'x', status: 'error' }), ['web_search:hits', 'codemode:x']);
  assert.deepEqual(names({ nested: [call('web_search')], output: 'x' }), ['web_search:x'], 'after a reload the script has what its call returned');
  assert.deepEqual(names({ nested: [seen, call('read')], output: 'x' }), ['web_search:hits', 'read:', 'codemode:x']);
  const steps = (script: Partial<ToolItem>) => flatSteps([call('codemode', {}, script)], (name) => name === 'task_update');
  assert.equal(failures(steps({ nested: [seen], status: 'error' })), 1, 'it failed after a call that went well');
  assert.equal(failures(steps({ nested: [call('read', {}, { status: 'error' })], status: 'error' })), 1);
  assert.notEqual(stepsText(steps({ nested: [call('task_update')] })), '', 'a script whose calls are hidden is itself what was done');
  assert.deepEqual(names({ nested: [call('bash', {}, { status: 'running' })], status: 'running' }), ['bash:']);
});

test('calls a script makes stay in its item, live and after the rebuild', () => {
  const start = (toolCallId: string, toolName: string, parentToolCallId?: string): PiEvent => ({ type: 'tool_execution_start', toolCallId, toolName, args: { q: toolCallId }, ...(parentToolCallId ? { parentToolCallId } : {}) });
  const end = (toolCallId: string, toolName: string, parentToolCallId?: string): PiEvent => ({ type: 'tool_execution_end', toolCallId, toolName, result: { content: [{ type: 'text', text: `out ${toolCallId}` }] }, isError: false, ...(parentToolCallId ? { parentToolCallId } : {}) });
  const at = (events: PiEvent[]) => applyEvents(emptyTranscript(), events.map((e, i) => [e, i] as const));
  const running = at([start('c', 'codemode'), start('c/1', 'web_search', 'c'), start('c/2', 'subagent', 'c'), start('c/2/1', 'read', 'c/2'), end('c/1', 'web_search', 'c')]);
  assert.equal(running.items.length, 1);
  const script = running.items[0] as ToolItem;
  assert.deepEqual(script.nested.map((n) => [n.name, n.status, n.output]), [['web_search', 'done', 'out c/1'], ['subagent', 'running', ''], ['read', 'running', '']]);
  const settled = applyEvents(running, [[{ type: 'agent_settled', aborted: true }, 9]]).items[0] as ToolItem;
  assert.deepEqual([settled.status, ...settled.nested.map((n) => n.status)], ['cancelled', 'done', 'cancelled', 'cancelled']);

  const entry = (id: string, parentId: string | null, message: object) => ({ type: 'message', id, parentId, timestamp: '2026-01-01T00:00:00Z', message }) as unknown as SessionEntry;
  const entries = () => [
    entry('1', null, { role: 'user', content: 'go' }),
    entry('2', '1', { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'codemode', arguments: { code: 'x' } }], stopReason: 'toolUse' }),
    entry('3', '2', { role: 'toolResult', toolCallId: 'c', toolName: 'codemode', content: [], isError: false, nestedCalls: { complete: true, calls: [{ id: 'c/1', name: 'web_search', arguments: { q: 'c/1' }, status: 'ok', durationMs: 5 }, { id: 'c/2', name: 'read', status: 'error', error: 'no file' }] } }),
  ];
  const nested = (prev?: typeof running) => (fromEntries(entries(), '3', prev).items[1] as ToolItem).nested.map((n) => [n.name, n.status, n.output]);
  assert.deepEqual(nested(), [['web_search', 'done', ''], ['read', 'error', 'no file']]);
  assert.deepEqual(nested(running)[0], ['web_search', 'done', 'out c/1'], 'what was seen live is kept');
});

test('after a restart a script\'s write still has the lines it changed, from its checkpoint', () => {
  const at = { timestamp: '2026-12-16T17:33:00.000Z' };
  const lines = { added: 3, removed: 1 };
  const entries = [
    { ...at, type: 'message', id: 'a', parentId: null, message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c', name: 'codemode', arguments: {} }], stopReason: 'toolUse' } },
    { ...at, type: 'custom', id: 'b', parentId: 'a', customType: 'nc-checkpoint', data: { toolCallId: 'c/1', lines } },
    { ...at, type: 'message', id: 'd', parentId: 'b', message: { role: 'toolResult', toolCallId: 'c', toolName: 'codemode', content: [], isError: false, nestedCalls: { complete: true, calls: [{ id: 'c/1', name: 'write', status: 'ok' }, { id: 'c/2', name: 'read', status: 'ok' }] } } },
  ] as unknown as SessionEntry[];
  const [script] = fromEntries(entries, 'd').items as ToolItem[];
  assert.deepEqual(script!.nested.map(writtenLines), [lines, undefined]);
});
