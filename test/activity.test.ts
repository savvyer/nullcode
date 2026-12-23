import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { ActivityTracker, isActivity, lostCache } from '../src/shared/activity.ts';
import type { PiEvent } from '../src/shared/pi-types.ts';

const update = (assistantMessageEvent: object) => ({ type: 'message_update', assistantMessageEvent }) as PiEvent;
const answered = (input: number, cacheRead = 0) => ({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'toolUse', usage: { input, output: 1, cacheRead, cacheWrite: 0 } } }) as unknown as PiEvent;
const progress = (total: number, cache: number, processed: number): PiEvent => ({ type: 'progress', progress: { total, cache, processed } });
const tool = (type: 'start' | 'end', toolCallId: string, extra = {}) => ({ type: `tool_execution_${type}`, toolCallId, toolName: toolCallId, ...extra }) as PiEvent;

test('the recorded turn goes through every state and ends with none', () => {
  const { events } = JSON.parse(readFileSync(path.join(import.meta.dirname, '..', 'src', 'renderer', 'mock', 'recorded-session.json'), 'utf8')) as { events: PiEvent[] };
  const tracker = new ActivityTracker();
  const seen: string[] = [];
  events.forEach((e, i) => { if (tracker.apply(e, i)) seen.push(tracker.value ? [tracker.value.kind, tracker.value.tool].filter(Boolean).join(':') : '-'); });
  assert.deepEqual(seen.slice(0, 9), ['waiting', 'prefill', 'thinking', 'writing', 'calling:bash', '-', 'running:bash', '-', 'waiting']);
  assert.equal(seen.at(-1), '-');
});

test('tools that run at once are counted; a script that waits for a call of its own is not', () => {
  const t = new ActivityTracker();
  t.apply(tool('start', 'a'), 1);
  t.apply(tool('start', 'b'), 2);
  assert.deepEqual(t.value, { kind: 'running', tool: 'b', since: 2, count: 2 });
  t.apply(tool('start', 'c', { parentToolCallId: 'a' }), 3);
  assert.deepEqual(t.value, { kind: 'running', tool: 'c', since: 3, count: 2 });
  t.apply(tool('end', 'c', { parentToolCallId: 'a' }), 3);
  t.apply(tool('end', 'b'), 4);
  assert.deepEqual(t.value, { kind: 'running', tool: 'a', since: 1, count: 1 });
  t.apply(tool('end', 'a'), 5);
  assert.equal(t.value, null);
});

test('a call carries a short copy of its arguments, for the app to show what it is about', () => {
  const t = new ActivityTracker();
  t.calling('web_fetch', { urls: ['https://a.test', 'https://b.test'], edits: [{ oldText: 'a' }, null], deep: { er: { est: { x: 1 } } } }, 1);
  assert.deepEqual(t.value?.args, { urls: ['https://a.test', 'https://b.test'], edits: [{ oldText: 'a' }], deep: { er: { est: undefined } } });
  t.calling('write', { path: 'a.txt', content: 'x'.repeat(5000) }, 2);
  assert.ok(JSON.stringify(t.value).length < 500);
  assert.equal(t.calling('write', { path: 'a.txt', content: 'x'.repeat(9000) }, 3), false, 'what grows past the copy changes nothing');
});

test('reading the prompt: how far it is, and whether the cache of the chat was lost', () => {
  const t = new ActivityTracker();
  t.apply({ type: 'turn_start' }, 1);
  t.apply({ type: 'progress', progress: { total: 48_000 } }, 2);
  assert.deepEqual(t.value, { kind: 'waiting', since: 1, progress: { total: 48_000 } }, 'any provider: the size of the request');
  t.apply({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending' } }, 3);
  assert.deepEqual(t.value, { kind: 'prefill', since: 1, progress: { total: 48_000 } }, 'any provider: the response is open');
  t.apply(progress(50_000, 0, 2_000), 5);
  assert.deepEqual(t.value, { kind: 'prefill', since: 1, progress: { total: 50_000, cache: 0, processed: 2_000 }, reread: false }, 'a first request has no cache to lose');
  t.apply(answered(50_000), 6);
  t.apply({ type: 'turn_start' }, 7);
  t.apply(progress(51_000, 50_000, 50_000), 8);
  assert.equal(t.value?.reread, false);
  t.apply({ type: 'turn_start' }, 9);
  t.apply(progress(51_000, 0, 10), 10);
  assert.equal(t.value?.reread, true);
  t.apply(update({ type: 'thinking_start', contentIndex: 0 }), 11);
  assert.equal(t.apply(progress(51_000, 0, 51_000), 12), false, 'a late report does not hide the answer');
  t.apply({ type: 'compaction_start', reason: 'threshold' }, 13);
  assert.equal(t.value?.kind, 'compacting');
  t.apply({ type: 'compaction_end', reason: 'threshold', result: {}, aborted: false, willRetry: false }, 14);
  t.apply({ type: 'turn_start' }, 15);
  t.apply(progress(9_000, 0, 10), 16);
  assert.equal(t.value?.reread, false, 'a compacted chat is a new prompt');
  assert.equal(lostCache(1_000, 1_000, 0), false, 'too short to matter');
});

test('a retry, and the shape check of what comes from pi\'s process', () => {
  const t = new ActivityTracker();
  t.apply({ type: 'auto_retry_start', attempt: 2, maxAttempts: 3, delayMs: 10, errorMessage: 'x' }, 1);
  assert.deepEqual(t.value, { kind: 'retrying', since: 1, attempt: 2, maxAttempts: 3 });
  assert.ok(isActivity(t.value));
  assert.ok(isActivity({ kind: 'calling', since: 1, tool: 'bash', args: { command: 'ls' } }));
  for (const bad of [null, 'bash', { kind: 'x', since: 1 }, { kind: 'running' }, { kind: 'running', since: 1, tool: 5 }, { kind: 'calling', since: 1, args: 'ls' }, { kind: 'prefill', since: 1, progress: {} }]) assert.equal(isActivity(bad), false);
});
