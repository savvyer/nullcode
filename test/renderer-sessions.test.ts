/** The features behind sessions and prompts, over a stand-in bridge. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { until } from './helpers/until.ts';

const FOLDER = path.resolve('project');
const state = { isStreaming: false, isCompacting: false, model: null };
const handlers = new Map<string, (arg: any) => unknown>();
const listeners = new Map<string, Array<(payload: any) => void>>();
const emit = (name: string, payload: unknown) => { for (const listener of listeners.get(name) ?? []) listener(payload); };
const calls: Array<[string, any]> = [];
const saved: any[] = [];
let projects: any[] = [];
let created = 0;
Object.assign(globalThis, {
  window: {
    addEventListener() {},
    nullcode: {
      on(name: string, listener: (payload: any) => void) {
        listeners.set(name, [...listeners.get(name) ?? [], listener]);
        return () => {};
      },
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
  return { sessionId: id, state, entries: [], leafId: null, queued: { steering: [], followUp: [] }, prompting: false };
};
handlers.set('sessions.list', () => ({ sessions: [...saved], projects }));
handlers.set('sessions.createNoFolder', opened);
handlers.set('sessions.create', opened);
handlers.set('turn.commands', () => []);
/** What an earlier run of the app left, and what is saved now. */
let left: Record<string, unknown> = {};
const kept = new Map<string, any>();
handlers.set('unsent.load', () => left);
handlers.set('unsent.save', ({ sessionId, content }) => { if (content) kept.set(sessionId ?? '', structuredClone(content)); else kept.delete(sessionId ?? ''); });
handlers.set('turn.dequeue', () => ({ removed: true, error: null }));
handlers.set('turn.prompt', () => ({ disposition: 'started' }));

// By URL: the renderer's modules need the DOM types, which the tests are checked without.
const load = (file: string): Promise<any> => import(pathToFileURL(path.join(import.meta.dirname, '../src/renderer', file)).href);
const { CTX } = await load('ctx.ts');
const { sessionLog } = await load('features/sessions.ts');
const { agentLoop } = await load('features/agent.ts');
const { attachments } = await load('features/attachments.ts');
const { comments, drafts } = await load('ui/changes-comments.ts');
const { projectTrust } = await load('features/project-trust.ts');
const { messageActions } = await load('features/message-actions.ts');
const { trustAsk } = await load('ui/modals.ts');

// The clock of the messages would keep the test running.
const every = globalThis.setInterval;
globalThis.setInterval = ((fn: () => void, ms: number) => every(fn, ms).unref()) as typeof setInterval;

const connected = new Set(['p']);
CTX.provide('app', {
  settings: { value: { defaultModel: 'p/m', defaultEffort: 'high' } },
  setSettings: (patch: unknown) => assert.fail(`a session changed the settings: ${JSON.stringify(patch)}`),
  keyFor: (provider: string) => connected.has(provider),
  model: (ref: string) => (connected.has(ref.split('/')[0]!) && ref !== 'p/unlisted' ? { ref } : undefined),
  load: async () => {},
});
for (const feature of [sessionLog, agentLoop, projectTrust, attachments, messageActions]) feature(CTX);
const sessions = CTX.need('sessions');
const agent = CTX.need('agent');
const tick = () => new Promise((resolve) => setTimeout(resolve, 30));

const comment = (id: number, text: string) => ({ id, path: 'x.ts', line: null, commit: null, text });
left = {
  '': { text: 'a new task', project: FOLDER },
  quit: {
    text: 'typed', mentions: [], comments: [comment(7, 'why')], commentDrafts: [comment(8, 'half')],
    sent: [
      { text: 'read @docs/a b.md', mentions: ['docs/a b.md'], attachments: [{ id: 'a1', kind: 'chat', sessionId: 'c1', name: 'Old' }], at: 1000 },
      { text: 'delivered', mentions: [], attachments: [], at: 1000 },
    ],
  },
};
await sessions.init();
const restoredDraft = [sessions.draft.draft.value, sessions.draft.project.value];

test.beforeEach(async () => {
  sessions.newDraft(null);
  sessions.draft.draft.value = '';
  sessions.draft.choice.value = {};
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

test('what was not sent comes back after a restart, except a message the session got', async () => {
  assert.deepEqual(restoredDraft, ['a new task', FOLDER]);
  const v = sessions.view('quit');
  assert.equal(v.draft.value, 'typed');
  assert.deepEqual([comments(v).value.map((c: any) => c.text), drafts(v).value.map((c: any) => c.text)], [['why'], ['half']]);
  const user = (id: string, content: string, timestamp: number) => ({ id, parentId: null, timestamp: '', type: 'message', message: { role: 'user', content, timestamp } });
  handlers.set('sessions.open', () => ({ ...opened(), sessionId: 'quit', entries: [user('e0', 'read "docs/a b.md"', 500), user('e1', 'delivered', 2000)], leafId: 'e1' }));
  sessions.select('quit');
  await tick();
  assert.equal(v.draft.value, 'read @docs/a b.md\n\ntyped');
  assert.deepEqual(v.attachments.value.map((a: any) => a.name), ['Old']);
  assert.deepEqual(CTX.need('attachments').mentions(v, v.draft.value), ['docs/a b.md']);
  assert.equal(calls.some(([name]) => name === 'turn.prompt'), false, 'nothing is sent by itself');
  assert.deepEqual([kept.get('quit').text, kept.get('quit').sent], [v.draft.value, []]);
  comments(v).value = [];
  drafts(v).value = [];
  v.draft.value = '';
  v.attachments.value = [];
  assert.equal(kept.has('quit'), false, 'nothing is left');
});

test('a queued message is kept until the session has it, and comes back whole by Edit or when pi ends', async () => {
  handlers.set('turn.prompt', () => ({ disposition: 'queued' }));
  const v = await sessions.startIn(null);
  CTX.need('attachments').pick(v, 'a.md');
  const queue = async (...steering: string[]) => {
    emit('pi.event', { sessionId: v.id, event: { type: 'queue_update', steering, followUp: [] } });
    await tick();
  };
  const block = '<file name="a.txt">\nA\n</file>\n';
  await agent.send(v, 'look at @a.md', [file], ['a.md']);
  await agent.send(v, 'look at @a.md', [], ['a.md']);
  await queue(`${block}look at a.md`, 'look at a.md');
  assert.deepEqual(kept.get(v.id).sent.map((m: any) => m.text), ['look at @a.md', 'look at @a.md']);

  await agent.dequeue(v, v.t.value.queued[1]);
  assert.deepEqual([v.draft.value, v.attachments.value], ['look at @a.md', []], 'of two alike the one that was taken');
  v.draft.value = '';
  await queue(`${block}look at a.md`);
  emit('session.status', { sessionId: v.id, status: 'stopped' });
  assert.deepEqual([v.draft.value, v.attachments.value.map((a: any) => a.token), v.sent.value], ['look at @a.md', ['t'], []]);

  v.draft.value = '';
  v.attachments.value = [];
  await agent.send(v, 'go on', [file], []);
  const entry = { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: `${block}go on`, timestamp: Date.now() } };
  handlers.set('sessions.entries', () => ({ entries: [entry], leafId: 'e1' }));
  calls.length = 0;
  await sessions.rebuild(v);
  assert.equal(kept.has(v.id), false);
  assert.deepEqual(calls.filter(([name]) => name === 'files.discardAttachment').map(([, arg]) => arg.token), ['t']);
  handlers.set('turn.prompt', () => ({ disposition: 'started' }));
});

test('of two queued messages with the same text, each keeps its own attachments', async () => {
  handlers.set('turn.prompt', () => ({ disposition: 'queued' }));
  const v = await sessions.startIn(null);
  const block = '<file name="a.txt">\nA\n</file>\n';
  const queue = async (...steering: string[]) => {
    emit('pi.event', { sessionId: v.id, event: { type: 'queue_update', steering, followUp: [] } });
    await tick();
  };
  await agent.send(v, 'look', [], []);
  await agent.send(v, 'look', [file], []);
  await queue('look', `${block}look`);
  await agent.dequeue(v, v.t.value.queued[1]);
  assert.deepEqual(v.attachments.value.map((a: any) => a.token), ['t']);

  v.draft.value = '';
  v.attachments.value = [];
  await agent.send(v, 'look', [file], []);
  // The model got the first; the second still waits after a stop.
  await queue(`${block}look`);
  const entry = { id: 'e1', parentId: null, timestamp: '', type: 'message', message: { role: 'user', content: 'look', timestamp: Date.now() } };
  handlers.set('sessions.entries', () => ({ entries: [entry], leafId: 'e1' }));
  await sessions.rebuild(v);
  assert.deepEqual(v.sent.value.map((m: any) => m.attachments.length), [1]);
  handlers.set('turn.prompt', () => ({ disposition: 'started' }));
});

test('a message still on its way to pi does not come back to the composer of a window opened again', async () => {
  const v = sessions.view('reopened');
  v.sent.value = [{ text: 'on its way', attachments: [], mentions: [], at: 1000 }];
  handlers.set('sessions.open', () => ({ ...opened(), sessionId: 'reopened', prompting: true }));
  await sessions.reopen(v);
  assert.deepEqual([v.draft.value, v.sent.value.length], ['', 1]);
  handlers.set('sessions.open', () => ({ ...opened(), sessionId: 'reopened', prompting: false }));
  await sessions.reopen(v);
  assert.deepEqual([v.draft.value, v.sent.value.length], ['on its way', 0]);
});

const createdWith = () => calls.filter(([name]) => name.startsWith('sessions.create')).map(([, arg]) => arg);
const running = (id: string) => ({ ...state, model: { provider: 'p', id }, thinkingLevel: 'high' });

test('a model and an effort picked before the first message start that session only', async () => {
  await agent.setModel(sessions.draft, 'p/other');
  await agent.setEffort(sessions.draft, 'low');
  const other = await sessions.startIn(FOLDER);
  assert.deepEqual(createdWith(), [{ projectPath: FOLDER, model: 'p/other', effort: 'low' }]);
  other.draft.value = 'unsent';
  // Away before the first message and back: the empty chat keeps what is picked in it.
  sessions.newDraft(null);
  assert.equal(agent.effectiveModel(sessions.draft), 'p/m', 'the next new session has the default');
  await agent.setModel(sessions.draft, 'p/third');
  sessions.select(other.id);
  sessions.newDraft(null);
  assert.equal(agent.effectiveModel(sessions.draft), 'p/third');
  calls.length = 0;
  await agent.send(sessions.draft, 'hi', [], []);
  sessions.newDraft(null);
  await agent.send(sessions.draft, 'hi', [], []);
  assert.deepEqual(createdWith(), [{ model: 'p/third' }, {}]);
});

test('an empty session moved to another folder keeps its picked model; a session with messages hands on nothing', async () => {
  handlers.set('turn.setModel', ({ model }) => running(model.slice(2)));
  handlers.set('turn.setEffort', () => running('other'));
  const v = await sessions.startIn(null);
  await agent.setModel(v, 'p/other');
  await agent.setEffort(v, 'low');
  calls.length = 0;
  const moved = await sessions.startIn(FOLDER);
  assert.deepEqual(createdWith(), [{ projectPath: FOLDER, model: 'p/other', effort: 'low' }]);
  saved.find((s) => s.id === moved.id).persisted = true;
  await sessions.refresh();
  calls.length = 0;
  await sessions.startIn(null);
  assert.deepEqual(createdWith(), [{}]);
});

test('a model and an effort picked while pi starts are the new session\'s, before its first message', async () => {
  handlers.set('turn.setModel', ({ model }) => running(model.slice(2)));
  handlers.set('turn.setEffort', () => running('late'));
  await agent.setModel(sessions.draft, 'p/other');
  const release = hold('sessions.createNoFolder');
  const sent = agent.send(sessions.draft, 'hi', [], []);
  await agent.setModel(sessions.draft, 'p/late');
  await agent.setEffort(sessions.draft, 'low');
  release();
  assert.equal(await sent, true);
  const turns = calls.filter(([name]) => ['turn.setModel', 'turn.setEffort', 'turn.prompt'].includes(name));
  assert.deepEqual(turns.map(([name, arg]) => [name, arg.model ?? arg.level ?? arg.text]), [['turn.setModel', 'p/late'], ['turn.setEffort', 'low'], ['turn.prompt', 'hi']]);
  assert.equal(agent.effectiveModel(sessions.active.value), 'p/late');
  assert.deepEqual(sessions.draft.choice.value, {}, 'the next new session has the defaults');

  sessions.newDraft(null);
  const releaseNext = hold('sessions.createNoFolder');
  const next = agent.send(sessions.draft, 'hi', [], []);
  sessions.newDraft(null);
  await agent.setModel(sessions.draft, 'p/other');
  calls.length = 0;
  releaseNext();
  assert.equal(await next, true);
  assert.equal(calls.some(([name]) => name === 'turn.setModel'), false, 'picked for another new session');
  assert.equal(agent.effectiveModel(sessions.draft), 'p/other');
});

test('a session that could not start keeps the picked model', async () => {
  const answer = handlers.get('sessions.createNoFolder')!;
  handlers.set('sessions.createNoFolder', () => { throw new Error('no'); });
  await agent.setModel(sessions.draft, 'p/other');
  assert.equal(await agent.send(sessions.draft, 'hi', [], []), false);
  handlers.set('sessions.createNoFolder', answer);
  assert.equal(agent.effectiveModel(sessions.draft), 'p/other');
});

test('a session whose model is gone says so until another one is picked', async () => {
  connected.add('gone');
  handlers.set('turn.setModel', ({ model }) => ({ ...running('m'), model: { provider: model.split('/')[0], id: model.split('/')[1] } }));
  const v = await sessions.startIn(null);
  await agent.setModel(v, 'gone/x');
  await agent.setModel(sessions.draft, 'gone/x');
  assert.equal(agent.lostModel(v), null);
  connected.delete('gone');
  assert.equal(agent.lostModel(v), null, 'it still runs on it');
  v.status.value = 'stopped';
  assert.equal(agent.lostModel(v), 'gone/x', 'its pi stopped when idle and cannot start on it again');
  assert.equal(await agent.send(v, 'hi', [], []), false);
  assert.equal(v.t.value.items.at(-1).error.code, 'model-not-found');
  v.state.value = running('unlisted');
  v.choice.value = { model: 'p/unlisted' };
  assert.equal(await agent.send(v, 'hi', [], []), true, 'its provider is there: the main process decides');
  v.choice.value = { model: 'gone/x' };
  v.status.value = 'idle';
  v.state.value = running('m');
  assert.equal(agent.lostModel(v), 'gone/x');
  const answers = await sessions.startIn(FOLDER);
  assert.equal(createdWith().at(-1).model, 'p/m', 'moved to another folder, it keeps the model that answers');
  assert.equal(agent.lostModel(answers), null);
  await agent.setModel(v, 'p/m');
  assert.equal(agent.lostModel(v), null);

  assert.equal(agent.lostModel(sessions.draft), 'gone/x');
  calls.length = 0;
  sessions.newDraft(null);
  assert.equal(await agent.send(sessions.draft, 'hi', [], []), false);
  assert.deepEqual([createdWith(), sessions.draft.t.value.items.at(-1).error.code, sessions.draft.draft.value], [[], 'model-not-found', 'hi']);

  // A saved session: its file names the model.
  const old = await sessions.startIn(null);
  saved.find((s) => s.id === old.id).model = { provider: 'gone', id: 'x' };
  await sessions.refresh();
  assert.equal(agent.lostModel(old), null, 'not known before pi runs');
  old.state.value = running('m');
  assert.equal(agent.lostModel(old), 'gone/x');
});
