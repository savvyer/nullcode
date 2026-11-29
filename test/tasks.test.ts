/**
 * The task list: its operations, and the tasks extension through the real pi and nullcode's host
 * against a scripted local OpenAI server: the session creates tasks, a subagent updates the same
 * list, the host reports each change, the model is reminded of open tasks after a run of turns
 * without a task tool, and deleting the session deletes its list.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { REMIND_AFTER_TURNS } from '../pi-extensions/tasks.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { taskListFile } from '../src/main/session-paths.ts';
import { addTasks, EMPTY_LIST, formatTasks, parseTaskList, updateTask, type Task, type TaskList } from '../src/shared/tasks.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-tasks-');
const requests: Array<{ who: 'session' | 'child'; tools: string[]; users: string[] }> = [];
let server: FakeServer;
let harness: Harness;
let project = '';

/** The scripted model; a subagent's first message starts with `CHILD`. */
async function answer(req: ScriptRequest, out: ScriptReply): Promise<void> {
  const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
  const who = users[0]?.startsWith('CHILD') ? 'child' : 'session';
  requests.push({ who, tools: req.tools, users });
  const tools = req.messages.filter((m) => m.role === 'tool').length;
  if (who === 'child') {
    if (tools === 0) out.call('task_update', { id: 2, status: 'completed', owner: 'child' });
    else out.text('child done');
  } else if (users[0]?.startsWith('TK_GO')) {
    if (tools === 0) out.call('task_create', { tasks: ['Plan', 'Delegate', 'Report'] });
    else if (tools === 1) out.call('subagent', { prompt: 'CHILD finish task 2', background: false });
    else out.text('session done');
  } else if (users[0]?.startsWith('TK_LONG')) {
    if (tools === 0) out.call('task_create', { tasks: ['Long work'] });
    else if (tools <= REMIND_AFTER_TURNS + 1) out.call('bash', { command: 'true' });
    else out.text('long done');
  } else out.text('idle');
}

before(async () => {
  server = await startFakeOpenAI(answer);
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = path.join(tmp, 'project');
  await mkdir(project);
});

const listFile = (sessionId: string) => taskListFile(harness.paths.sessionsDir, sessionId);

test('the session and its subagent share one list; each change is reported; deleting the session deletes it', async () => {
  const { sessionId } = await harness.service.create(project);
  const reported: Task[][] = [];
  const off = harness.service.on('pi.event', (p) => { if (p.sessionId === sessionId && p.event.type === 'tasks') reported.push(p.event.tasks); });
  await harness.service.prompt(sessionId, 'TK_GO', []);
  await until(() => requests.some((r) => r.who === 'session' && r.users.length === 1 && r.tools.length > 0) && harness.service.status(sessionId) === 'idle' && reported.length >= 2, 'the turn');
  off();

  const session = requests.find((r) => r.who === 'session')!;
  for (const tool of ['task_create', 'task_update', 'task_list']) assert.ok(session.tools.includes(tool), tool);
  assert.ok(requests.find((r) => r.who === 'child')!.tools.includes('task_update'), 'the subagent gets the task tools');

  const list = parseTaskList(JSON.parse(await readFile(listFile(sessionId), 'utf8')));
  assert.deepEqual(list?.tasks.map((t) => [t.id, t.status, t.owner ?? null]), [[1, 'pending', null], [2, 'completed', 'child'], [3, 'pending', null]]);
  assert.deepEqual(reported.map((tasks) => tasks.filter((t) => t.status === 'completed').length), [0, 1], 'the subagent\'s change reaches the session\'s events');

  await harness.service.delete([sessionId]);
  assert.equal(existsSync(listFile(sessionId)), false);
});

test(`open tasks are shown to the model again after ${REMIND_AFTER_TURNS} turns without a task tool`, async () => {
  const { sessionId } = await harness.service.create(project);
  const since = requests.length;
  await harness.service.prompt(sessionId, 'TK_LONG', []);
  await until(() => requests.length - since === REMIND_AFTER_TURNS + 3 && harness.service.status(sessionId) === 'idle', 'the long turn');
  const reminded = requests.slice(since).findIndex((r) => r.users.some((u) => u.includes('Task list:\n#1 [pending] Long work')));
  assert.equal(reminded, REMIND_AFTER_TURNS + 1, `first request with the reminder: after the create call and ${REMIND_AFTER_TURNS} turns without one`);
});

test('list operations: create, update, delete, a new list after a finished one, errors the model reads', () => {
  const a = addTasks(EMPTY_LIST, ['  Read  the code ', '', 'Write tests']);
  assert.ok(a.ok);
  assert.deepEqual(a.list, { v: 1, next: 3, tasks: [{ id: 1, subject: 'Read the code', status: 'pending' }, { id: 2, subject: 'Write tests', status: 'pending' }] });
  const b = updateTask(a.list, { id: 1, status: 'in_progress', owner: 'sa-x' });
  assert.ok(b.ok);
  assert.deepEqual(b.list.tasks[0], { id: 1, subject: 'Read the code', status: 'in_progress', owner: 'sa-x' });
  const c = updateTask(b.list, { id: 1, owner: ' ' });
  assert.ok(c.ok && !('owner' in c.list.tasks[0]!), 'an empty owner clears it');
  const d = updateTask(c.list, { id: 2, status: 'deleted' });
  assert.ok(d.ok);
  assert.deepEqual(d.list.tasks.map((t) => t.id), [1]);
  const e = addTasks(d.list, ['Next']);
  assert.ok(e.ok && e.list.tasks.at(-1)!.id === 3, 'ids are not reused');

  const finished: TaskList = { v: 1, next: 3, tasks: [{ id: 1, subject: 'x', status: 'completed' }, { id: 2, subject: 'y', status: 'completed' }] };
  const fresh = addTasks(finished, ['New work']);
  assert.ok(fresh.ok);
  assert.deepEqual(fresh.list.tasks, [{ id: 3, subject: 'New work', status: 'pending' }], 'a finished list is replaced; ids go on counting');

  assert.deepEqual(addTasks(EMPTY_LIST, [' ']), { ok: false, error: 'no task subjects given' });
  const missing = updateTask(EMPTY_LIST, { id: 4, status: 'completed' });
  assert.ok(!missing.ok && /list is empty and earlier ids are gone; add only the remaining tasks with task_create/.test(missing.error), 'a fork sees ids of a list it does not have');
  assert.deepEqual(updateTask(a.list, { id: 1, subject: ' ' }), { ok: false, error: 'nothing to change: give status, subject or owner' });
  assert.equal(formatTasks([{ id: 2, subject: 'S', status: 'in_progress', owner: 'sa-1' }]), '#2 [in_progress] S (sa-1)');

  assert.equal(parseTaskList({ v: 1, next: 1, tasks: [{ id: 0, subject: 'x', status: 'pending' }] }), null);
  assert.equal(parseTaskList({ v: 1, next: 1, tasks: [{ id: 1, subject: 'x', status: 'done' }] }), null);
  assert.equal(parseTaskList({ v: 2, next: 1, tasks: [] }), null);
});
