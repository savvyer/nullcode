/** The features behind sessions and prompts, over a stand-in bridge. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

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
const { trustAsk } = await load('ui/modals.ts');

const connected = new Set(['p']);
CTX.provide('app', {
  settings: { value: { defaultModel: 'p/m', defaultEffort: 'high' } },
  setSettings: (patch: unknown) => assert.fail(`a session changed the settings: ${JSON.stringify(patch)}`),
  keyFor: (provider: string) => connected.has(provider),
  model: (ref: string) => (connected.has(ref.split('/')[0]!) && ref !== 'p/unlisted' ? { ref } : undefined),
});
for (const feature of [sessionLog, agentLoop, projectTrust]) feature(CTX);
const sessions = CTX.need('sessions');
const agent = CTX.need('agent');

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
