/** The features behind sessions and prompts, over a stand-in bridge. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { until } from './helpers/until.ts';

const FOLDER = path.resolve('project');
const state = { isStreaming: false, isCompacting: false, model: null };
const handlers = new Map<string, (arg: any) => unknown>();
const calls: Array<[string, any]> = [];
const saved: any[] = [];
let projects: any[] = [];
let created = 0;
Object.assign(globalThis, {
  window: {
    addEventListener() {},
    nullcode: {
      on: () => () => {},
      async call(name: string, arg: unknown) {
        calls.push([name, arg]);
        return { ok: true, value: await handlers.get(name)?.(arg) ?? null };
      },
    },
  },
});
const opened = () => {
  const id = `s${++created}`;
  saved.push({ id, kind: 'nofolder', project: FOLDER, status: 'idle', persisted: false, modifiedAt: '' });
  return { sessionId: id, state, entries: [], leafId: null, queued: { steering: [], followUp: [] } };
};
handlers.set('sessions.list', () => ({ sessions: [...saved], projects }));
handlers.set('sessions.createNoFolder', opened);
handlers.set('sessions.create', opened);
handlers.set('turn.commands', () => []);
handlers.set('turn.prompt', () => ({ disposition: 'started' }));

// By URL: the renderer's modules need the DOM types, which the tests are checked without.
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(import.meta.dirname, '../src/renderer', file)).href);
const { CTX } = await load('ctx.ts');
const { sessionLog } = await load('features/sessions.ts');
const { agentLoop } = await load('features/agent.ts');
const { projectTrust } = await load('features/project-trust.ts');
const { messageActions } = await load('features/message-actions.ts');
const { trustAsk } = await load('ui/modals.ts');

// The clock of the messages would keep the test running.
const every = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => every(fn, ms).unref()) as typeof setInterval;

CTX.provide('app', { settings: { value: { defaultModel: 'p/m' } }, keyFor: () => true });
for (const feature of [sessionLog, agentLoop, projectTrust, messageActions]) feature(CTX);
const sessions = CTX.need('sessions');
const agent = CTX.need('agent');

test.beforeEach(async () => {
  sessions.newDraft(null);
  sessions.draft.draft.value = '';
  saved.length = 0;
  await sessions.refresh();
  calls.length = 0;
});

/** Holds a call until `release`. */
function hold(name: string) {
  const answer = handlers.get(name)!;
  const { promise, resolve } = Promise.withResolvers<void>();
  handlers.set(name, async (arg) => {
    await promise;
    return answer(arg);
  });
  return () => {
    handlers.set(name, answer);
    resolve();
  };
}
const closed = () => calls.filter(([name]) => name === 'sessions.close').map(([, arg]) => arg.sessionId);
const file = { id: 'a1', kind: 'upload', token: 't', name: 'a.txt', size: 1, fileKind: 'text' };

test('leaving a new session closes it only when it is empty and no message is on its way', async () => {
  const empty = await sessions.startIn(null);
  sessions.select(null);
  assert.deepEqual(closed(), [empty.id]);
  const files = await sessions.startIn(null);
  files.attachments.value = [file];
  sessions.select(null);
  const sending = await sessions.startIn(null);
  sending.sending.value = true;
  sessions.select(null);
  assert.deepEqual(closed(), [empty.id]);
});

test('what is typed while the first message starts pi goes to the new session', async () => {
  const release = hold('sessions.createNoFolder');
  const sent = agent.send(sessions.draft, 'first', [], []);
  assert.equal(sessions.draft.sending.value, true);
  sessions.draft.draft.value = 'second';
  sessions.draft.attachments.value = [file];
  release();
  assert.equal(await sent, true);
  const v = sessions.active.value;
  assert.equal(v.id, sessions.list.value[0].id);
  assert.deepEqual([v.draft.value, v.attachments.value], ['second', [file]]);
  assert.deepEqual([sessions.draft.draft.value, sessions.draft.attachments.value, sessions.draft.sending.value], ['', [], false]);
});

test('a user who went elsewhere while pi started stays there; the message is still sent', async () => {
  const release = hold('sessions.createNoFolder');
  const sent = agent.send(sessions.draft, 'first', [], []);
  sessions.newDraft(null);
  sessions.draft.draft.value = 'another task';
  release();
  assert.equal(await sent, true);
  assert.equal(sessions.activeId.value, null);
  assert.equal(sessions.draft.draft.value, 'another task');
  assert.equal(calls.find(([name]) => name === 'turn.prompt')![1].text, 'first');
});

test('a prompt that failed comes back before what was typed meanwhile', async () => {
  const v = await sessions.startIn(null);
  const answer = handlers.get('turn.prompt')!;
  handlers.set('turn.prompt', () => { throw new Error('gone'); });
  const release = hold('turn.prompt');
  const sent = agent.send(v, 'first', [file], []);
  v.draft.value = 'second';
  release();
  assert.equal(await sent, false);
  handlers.set('turn.prompt', answer);
  assert.equal(v.draft.value, 'first\n\nsecond');
  assert.deepEqual(v.attachments.value, [file]);
});

test('choosing a folder in the draft asks for its trust at once', async () => {
  projects = [{ path: FOLDER, name: 'project', exists: true, hasPiDir: true, trust: 'unset' }];
  sessions.draft.project.value = FOLDER;
  assert.equal(trustAsk.value, null, 'the folder is not known yet');
  await sessions.refresh();
  assert.equal(trustAsk.value?.path, FOLDER);
});

test('"Branch from here" pressed again while the branch is being made makes no second one', async () => {
  const other = await sessions.startIn(null);
  const v = await sessions.startIn(null);
  handlers.set('sessions.fork', () => ({ ...opened(), prefill: null }));
  const release = hold('sessions.fork');
  const { run } = CTX.registry('ui.messageActions').get('fork');
  const item = { kind: 'text', entryId: 'e1' };
  const forks = () => calls.filter(([name]) => name === 'sessions.fork').length;
  run(v, item);
  run(v, item);
  assert.equal(forks(), 1);
  run(other, item);
  assert.equal(forks(), 2, 'another session does not wait for it');
  release();
  await until(() => sessions.activeId.value !== v.id, 'the branch');
  run(sessions.active.value, item);
  assert.equal(forks(), 3, 'a later one is another branch');
});
