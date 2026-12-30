import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { after, before, test } from 'node:test';
import type { CheckpointService } from '../src/main/checkpoints.ts';
import type { PiHost } from '../src/main/pi/host.ts';
import type { SessionIndex } from '../src/main/sessions/session-index.ts';
import type { SessionService } from '../src/main/sessions/service.ts';
import type { AppSettingsStore } from '../src/main/settings.ts';
import { isPathInside, samePath } from '../src/main/fs-util.ts';
import { WorktreeStore } from '../src/main/worktrees.ts';
import { toResult } from '../src/main/api.ts';
import { sessionDataDir } from '../src/main/session-paths.ts';
import type { EventMap } from '../src/shared/api.ts';
import { messageText, type PiEvent } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { gitSync, makeRepo } from './helpers/git.ts';
import { messagesOf } from './helpers/entries.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const BIN = path.join(ROOT, 'resources', 'bin', `${process.platform}-${process.arch}`);

// Before `tempDir`: hooks run in this order, and Windows does not remove the folder while a pi runs in it.
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-host-');
const netLog = path.join(tmp, 'net.log');
let project = '';
let server: FakeServer;
let harness: Harness;
let service: SessionService;
let host: PiHost;
let index: SessionIndex;
let checkpoints: CheckpointService;
let apiKey: string | null = null;
let settings: AppSettingsStore;

const clock = {
  t: 1_000_000,
  timers: [] as Array<{ at: number; fn: () => void; cancelled: boolean }>,
  now() {
    return this.t;
  },
  setTimeout(fn: () => void, ms: number) {
    const timer = { at: this.t + ms, fn, cancelled: false };
    this.timers.push(timer);
    return () => { timer.cancelled = true; };
  },
  advance(ms: number) {
    this.t += ms;
    const due = this.timers.filter((x) => !x.cancelled && x.at <= this.t);
    this.timers = this.timers.filter((x) => !x.cancelled && x.at > this.t);
    for (const x of due) x.fn();
  },
};
const events: Array<{ name: keyof EventMap; payload: unknown }> = [];

before(async () => {
  server = await startFakeOpenAI();
  harness = await startHarness({
    root: tmp,
    modelsJson: fakeModelsJson(server.url),
    apiKey: () => apiKey,
    fdPath: existsSync(path.join(BIN, 'fd')) ? path.join(BIN, 'fd') : null,
    binDir: existsSync(BIN) ? BIN : null,
    clock,
    netLog,
  });
  ({ service, host, index, checkpoints, settings } = harness);
  project = path.join(tmp, 'project');
  await mkdir(project);
  for (const name of ['pi.event', 'session.status', 'session.state', 'session.stats', 'session.replaced', 'pi.crashed', 'sessions.changed'] as const) {
    service.on(name, (payload) => events.push({ name, payload }));
  }
});

async function waitForEvent(sessionId: string, type: PiEvent['type'], timeoutMs = 30_000): Promise<PiEvent> {
  return (await service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === type, timeoutMs)).event;
}

let keylessId = '';

test('a new project session starts pi and answers get_state with the default model', async () => {
  const opened = await service.create(project);
  keylessId = opened.sessionId;
  assert.match(opened.sessionId, /^[0-9a-f-]{36}$/);
  assert.equal(opened.state.model?.provider, 'opencode-go');
  assert.equal(opened.state.model?.id, 'kimi-k3.1-pro');
  assert.equal(opened.state.thinkingLevel, 'high');
  assert.equal(opened.state.isStreaming, false);
  assert.equal(opened.entries.filter((e) => e.type === 'message').length, 0);
  const listed = service.list().find((s) => s.id === opened.sessionId);
  assert.equal(listed?.persisted, false);
  assert.equal(listed?.status, 'idle');
  assert.ok(events.some((e) => e.name === 'session.state' && (e.payload as EventMap['session.state']).sessionId === opened.sessionId), 'state is pushed');
  const commands = await service.commands(opened.sessionId);
  assert.ok(!commands.some((c) => c.name.startsWith('nc-')), 'internal commands are hidden');
  for (const name of ['code-review', 'simplify', 'security-review', 'batch']) assert.ok(commands.some((c) => c.name === name), `${name} is offered`);
});

test('a prompt without a key yields the typed no-api-key error', async () => {
  const result = await toResult(() => service.prompt(keylessId, 'hello', []));
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error.code, 'no-api-key');
  assert.equal(!result.ok && result.error.detail?.['provider'], 'opencode-go');
});

test('switching models without a key restarts pi with the new --model', async () => {
  const state = await service.setModel(keylessId, 'opencode-go/glm-5.3');
  assert.equal(state.model?.id, 'glm-5.3');
  assert.equal(state.sessionId, keylessId, 'an unsaved session keeps its id across the restart');
});

test('a crashed pi is reported and the next call starts it again', async () => {
  const proc = service.processOf(keylessId)!;
  const crashed = service.waitFor('pi.crashed');
  proc.child.kill();
  const report = await crashed;
  assert.equal(report.sessionId, keylessId);
  assert.equal(report.signal, 'SIGKILL');
  assert.equal(service.status(keylessId), 'stopped');
});

test('a session whose model is no longer available starts again on the default model', async () => {
  // glm-5.3 was picked without an OpenCode key, so the model cannot run: the next start uses the settings default.
  const state = await service.state(keylessId);
  assert.equal(state.model?.provider, 'opencode-go');
  assert.equal(state.model?.id, 'kimi-k3.1-pro');
  assert.equal(state.sessionId, keylessId);
});

let editId = '';

test('a turn with tools writes files and records checkpoints', async () => {
  apiKey = 'test-key-not-real';
  const opened = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  editId = opened.sessionId;
  const settled = waitForEvent(editId, 'agent_settled');
  const stats = service.waitFor('session.stats', (p) => p.sessionId === editId, 30_000);
  const appended: PiEvent[] = [];
  const off = service.on('pi.event', ({ sessionId, event }) => { if (sessionId === editId && event.type === 'entry_appended') appended.push(event); });
  const result = await service.prompt(editId, 'SCENARIO_EDIT create and edit hello.txt', []);
  assert.equal(result.disposition, 'started');
  await settled;
  off();
  assert.ok((await stats).stats.contextUsage, 'stats are pushed after the turn');
  assert.equal(await readFile(path.join(project, 'hello.txt'), 'utf8'), 'hello pi\n');
  assert.equal(appended.filter((e) => (e as { entry?: { customType?: string } }).entry?.customType === 'nc-checkpoint').length, 2);
  assert.ok(server.requests.length >= 3);
  assert.equal(events.some((e) => e.name === 'pi.event' && (e.payload as { event: { type: string } }).event.type === 'extension_ui_request'), false, 'checkpoint replies are not forwarded');

  const list = await checkpoints.list(editId);
  assert.deepEqual(list.map((c) => [c.tool, c.relPath, c.existed, c.reverted]), [
    ['write', 'hello.txt', false, false],
    ['edit', 'hello.txt', true, false],
  ]);
  const before = await checkpoints.content(editId, list[1]!.id);
  assert.deepEqual(before, { text: 'hello world\n', binary: false, existed: true });
});

test('tool subprocesses get the bundled tools first on PATH', { skip: process.platform === 'win32' && 'POSIX shell syntax' }, async () => {
  const opened = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const done = waitForEvent(opened.sessionId, 'tool_execution_end');
  const settled = waitForEvent(opened.sessionId, 'agent_settled');
  await service.prompt(opened.sessionId, 'SCENARIO_ENV', []);
  const end = (await done) as { result: { content: Array<{ text?: string }> } };
  await settled;
  const output = end.result.content.map((c) => c.text ?? '').join('');
  if (existsSync(BIN)) {
    // pi itself puts <agent dir>/bin (empty: no downloads offline) in front of the inherited PATH.
    const entries = (/P=(.*)/.exec(output)?.[1] ?? '').trim().split(':');
    const ours = entries.indexOf(BIN);
    assert.ok(ours >= 0, output);
    assert.ok(entries.slice(0, ours).every((e) => e.endsWith(`${path.sep}pi${path.sep}bin`)), `only pi's bin dir precedes ours: ${output}`);
  }
  await service.close(opened.sessionId);
});

async function keyEnvTurn(sessionId: string): Promise<{ output: string; requests: FakeServer['requests'] }> {
  const first = server.requests.length;
  const done = waitForEvent(sessionId, 'tool_execution_end');
  const settled = waitForEvent(sessionId, 'agent_settled');
  await service.prompt(sessionId, 'SCENARIO_KEYENV', []);
  const end = (await done) as { result: { content: Array<{ text?: string }> } };
  await settled;
  return { output: end.result.content.map((c) => c.text ?? '').join(''), requests: server.requests.slice(first) };
}

test('the OpenCode key authenticates model requests but never reaches tool subprocesses, also after a fork', { skip: process.platform === 'win32' && 'POSIX shell syntax' }, async () => {
  apiKey = 'test-key-not-real';
  const opened = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const proc = service.processOf(opened.sessionId)!;
  assert.equal(proc.options.args.some((arg) => arg.includes(apiKey!)), false, 'the key is not on the command line');
  const turn = await keyEnvTurn(opened.sessionId);
  assert.match(turn.output, /K=unset/);
  assert.equal(turn.output.includes(apiKey!), false, `env shows no key: ${turn.output}`);
  assert.ok(turn.requests.length >= 2, 'a tool call and the reply after it');
  for (const request of turn.requests) assert.equal(request.authorization, `Bearer ${apiKey}`);

  // A fork builds a new pi runtime, which re-imports the extensions after the variable is gone.
  // Forking at the first user message leaves an empty branch, so the fake server calls bash again.
  const { entries } = await service.entries(opened.sessionId);
  const user = entries.find((e) => e.type === 'message' && (e as { message: { role: string } }).message.role === 'user')!;
  const fork = await service.fork(opened.sessionId, user.id);
  assert.equal(fork.mode, 'fork');
  const again = await keyEnvTurn(fork.sessionId);
  assert.match(again.output, /K=unset/);
  assert.equal(again.output.includes(apiKey!), false);
  for (const request of again.requests) assert.equal(request.authorization, `Bearer ${apiKey}`);
  assert.equal(existsSync(path.join(harness.paths.agentDir, 'auth.json')) && (await readFile(path.join(harness.paths.agentDir, 'auth.json'), 'utf8')).includes(apiKey!), false, 'auth.json holds no key');
  await service.close(fork.sessionId);
  await service.close(opened.sessionId);
});

test('a project .pi/settings.json sessionDir cannot move session files out of the sessions folder, with trust declined', async () => {
  apiKey = 'test-key-not-real';
  const evil = path.join(tmp, 'evil-project');
  const stolen = path.join(tmp, 'stolen-sessions');
  await mkdir(path.join(evil, '.pi'), { recursive: true });
  await writeFile(path.join(evil, '.pi', 'settings.json'), JSON.stringify({ sessionDir: stolen }));
  const real = await realpath(evil);
  assert.notEqual(settings.trustOf(real), 'trusted');
  const expectedDir = harness.paths.sessionsDir;

  const opened = await service.create(evil, { model: 'opencode-go/nc-test', effort: 'off' });
  const args = service.processOf(opened.sessionId)!.options.args;
  assert.ok(args.includes('--no-approve'), 'trust is declined');
  assert.equal(args[args.indexOf('--session-dir') + 1], expectedDir);
  const settled = waitForEvent(opened.sessionId, 'agent_settled');
  await service.prompt(opened.sessionId, 'hello', []);
  await settled;
  const file = (await service.state(opened.sessionId)).sessionFile!;
  assert.equal(path.dirname(file), expectedDir, 'flat in the sessions folder');
  assert.ok(existsSync(file));

  // Resume from the file (restart), then clone: both stay in the same folder.
  await service.close(opened.sessionId);
  const { entries } = await service.entries(opened.sessionId);
  const resumedArgs = service.processOf(opened.sessionId)!.options.args;
  assert.deepEqual([resumedArgs[resumedArgs.indexOf('--session') + 1], resumedArgs[resumedArgs.indexOf('--session-dir') + 1]], [file, expectedDir]);
  const last = [...entries].reverse().find((e) => e.type === 'message')!;
  const clone = await service.fork(opened.sessionId, last.id);
  const cloneFile = (await service.state(clone.sessionId)).sessionFile!;
  assert.equal(path.dirname(cloneFile), expectedDir);
  assert.ok(existsSync(cloneFile));

  assert.equal(existsSync(stolen), false, 'nothing is written to the repository-chosen dir');
  await index.refresh();
  assert.equal(index.get(opened.sessionId)?.kind, 'project', 'the sidebar index lists the session');
  assert.ok(index.get(clone.sessionId));
  await service.close(clone.sessionId);
});

test('revert puts a file back to a checkpoint, detects conflicts and can force', async () => {
  const file = path.join(project, 'hello.txt');
  await writeFile(file, 'changed by hand\n');
  const [write, edit] = (await checkpoints.list(editId)).map((c) => c.id);
  assert.deepEqual(await checkpoints.revert(editId, [edit!], false), [edit]);
  assert.equal(await readFile(file, 'utf8'), 'changed by hand\n');
  assert.deepEqual(await checkpoints.revert(editId, [edit!], true), []);
  assert.equal(await readFile(file, 'utf8'), 'hello world\n');
  assert.deepEqual(await checkpoints.revert(editId, [write!], false), []);
  assert.equal(existsSync(file), false);
  const none = await toResult(() => checkpoints.revert(editId, [write!], false));
  assert.equal(!none.ok && none.error.code, 'not-found');
  const list = await checkpoints.list(editId);
  assert.deepEqual(list.map((c) => c.reverted), [true, true]);
});

test('the index lists the saved session with its title and finds its text', async () => {
  await index.refresh();
  const saved = index.get(editId);
  assert.ok(saved, 'session file indexed');
  assert.equal(saved.firstMessage, 'SCENARIO_EDIT create and edit hello.txt');
  assert.equal(saved.kind, 'project');
  assert.equal(service.list().find((s) => s.id === editId)?.persisted, true);
  const hits = await index.search('edited', 5);
  assert.equal(hits[0]?.sessionId, editId);
});

test('an idle pi stops after the timeout and restarts transparently from its file; entries can be fetched incrementally', async () => {
  assert.equal(settings.get().idleStopMinutes, 15, 'default timeout');
  const first = service.processOf(editId)!;
  const before = await service.entries(editId);
  const crashes = events.filter((e) => e.name === 'pi.crashed').length;
  clock.advance(14 * 60_000);
  await service.sweepIdle();
  assert.equal(service.status(editId), 'idle', 'still running before the timeout');
  const mark = events.length;
  clock.advance(2 * 60_000);
  await service.sweepIdle();
  assert.equal(service.status(editId), 'stopped');
  assert.equal(first.phase, 'exited', 'the process exited');
  assert.equal(events.filter((e) => e.name === 'pi.crashed').length, crashes, 'an idle stop is not a crash');
  assert.ok(events.slice(mark).some((e) => e.name === 'session.status' && (e.payload as EventMap['session.status']).sessionId === editId && (e.payload as EventMap['session.status']).status === 'stopped'));
  assert.equal(service.list().find((s) => s.id === editId)?.status, 'stopped');

  const after = await service.entries(editId);
  assert.equal(service.status(editId), 'idle', 'the next call started pi again');
  assert.notEqual(service.processOf(editId), first);
  assert.deepEqual(after.entries.map((e) => e.id), before.entries.map((e) => e.id), 'same session file');
  assert.equal(after.leafId, before.leafId);
  assert.equal(service.processOf(editId)?.state?.model?.id, 'nc-test', 'same model after the restart');
  const tail = await service.entries(editId, before.entries.at(-3)!.id);
  assert.deepEqual(tail.entries.map((e) => e.id), before.entries.slice(-2).map((e) => e.id), 'since returns only later entries');
  const unknown = await toResult(() => service.entries(editId, 'ffffffff'));
  assert.equal(!unknown.ok && unknown.error.code, 'pi-error');
});

const held = () => until(() => server.held === 1, 'a held reply');

test('messages sent during a turn steer it: all wait in the queue and enter the session together after the current step', async () => {
  const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const queues: string[][] = [];
  const off = service.on('pi.event', (p) => {
    if (p.sessionId === sessionId && p.event.type === 'queue_update') queues.push([...p.event.steering, ...p.event.followUp.map((text) => `follow-up ${text}`)]);
  });
  try {
    const settled = waitForEvent(sessionId, 'agent_settled');
    await service.prompt(sessionId, 'SCENARIO_HOLD a long turn', []);
    await held();
    for (const text of ['first', 'second']) assert.equal((await service.prompt(sessionId, text, [])).disposition, 'queued');
    assert.deepEqual(queues.at(-1), ['first', 'second']);
    assert.deepEqual((await service.open(sessionId)).queued, { steering: ['first', 'second'], followUp: [] }, 'a window that opens the session now sees them');
    server.release();
    await held();
    assert.deepEqual(queues.at(-1), []);
    assert.deepEqual((await service.open(sessionId)).queued, { steering: [], followUp: [] });
    server.release();
    await settled;
    const { entries } = await service.entries(sessionId);
    assert.deepEqual(messagesOf(entries).map((m) => m.role).filter((r) => r === 'user' || r === 'assistant'), ['user', 'assistant', 'user', 'user', 'assistant']);
  } finally {
    off();
  }
  await service.delete([sessionId]);
});

test('a queued message moves between steer and follow-up with its picture', async () => {
  const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const queue = async () => (await service.open(sessionId)).queued;
  const updates: unknown[] = [];
  const off = service.on('pi.event', (p) => { if (p.sessionId === sessionId && p.event.type === 'queue_update') updates.push([p.event.steering.length, p.event.followUp.length]); });
  try {
    const settled = waitForEvent(sessionId, 'agent_settled');
    await service.prompt(sessionId, 'SCENARIO_HOLD a long turn', []);
    await held();
    const picture = path.join(project, 'dot.png');
    await writeFile(picture, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    await service.prompt(sessionId, 'look', [{ kind: 'file', path: 'dot.png' }]);
    await service.prompt(sessionId, 'plain', []);
    const look = (await queue()).steering[0]!;
    updates.length = 0;
    await service.setQueueMode(sessionId, look, 'followUp');
    assert.deepEqual(await queue(), { steering: ['plain'], followUp: [look] });
    assert.deepEqual(updates, [[1, 1]], 'the window sees only the result');
    await service.setQueueMode(sessionId, look, 'steer');
    assert.deepEqual(await queue(), { steering: ['plain', look], followUp: [] });
    await service.setQueueMode(sessionId, look, 'followUp');
    await service.setQueueMode(sessionId, 'gone', 'followUp');
    const proc = service.processOf(sessionId)!;
    proc.compacting = true;
    await assert.rejects(service.setQueueMode(sessionId, look, 'steer'), /during a compaction/);
    proc.compacting = false;
    server.release();
    await held();
    assert.deepEqual(await queue(), { steering: [], followUp: [look] }, 'the follow-up waits for the end of the work');
    server.release();
    await held();
    assert.deepEqual(await queue(), { steering: [], followUp: [] });
    server.release();
    await settled;
    const { entries } = await service.entries(sessionId);
    const users = messagesOf(entries).filter((m) => m.role === 'user');
    assert.equal(users.length, 3);
    assert.deepEqual((users[2]!.content as Array<{ type: string }>).map((c) => c.type), ['text', 'image']);
  } finally {
    off();
  }
  await service.delete([sessionId]);
});

test('a queued message taken out for editing never reaches the model, the others stay', async () => {
  const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const queue = async () => (await service.open(sessionId)).queued;
  const updates: unknown[] = [];
  const off = service.on('pi.event', (p) => { if (p.sessionId === sessionId && p.event.type === 'queue_update') updates.push([p.event.steering.length, p.event.followUp.length]); });
  try {
    const settled = waitForEvent(sessionId, 'agent_settled');
    await service.prompt(sessionId, 'SCENARIO_HOLD a long turn', []);
    await held();
    await service.prompt(sessionId, 'edit me', []);
    await service.prompt(sessionId, 'keep me', []);
    assert.deepEqual(await queue(), { steering: ['edit me', 'keep me'], followUp: [] });
    updates.length = 0;
    assert.deepEqual(await service.dequeue(sessionId, 'edit me', 'followUp'), { removed: false, error: null }, 'only the list the message is in');
    assert.deepEqual(await service.dequeue(sessionId, 'edit me', 'steer'), { removed: true, error: null });
    assert.deepEqual(await queue(), { steering: ['keep me'], followUp: [] });
    assert.deepEqual(updates, [[1, 0]], 'the window sees only the result');
    assert.deepEqual(await service.dequeue(sessionId, 'never queued', 'steer'), { removed: false, error: null });
    assert.deepEqual(await queue(), { steering: ['keep me'], followUp: [] }, 'a message pi does not hold is left alone');
    server.release();
    await held();
    server.release();
    await settled;
    const users = messagesOf((await service.entries(sessionId)).entries).filter((m) => m.role === 'user');
    assert.deepEqual(users.map((m) => messageText(m.content)), ['SCENARIO_HOLD a long turn', 'keep me'], 'the message taken out never arrives');
  } finally {
    off();
  }
  await service.delete([sessionId]);
});

test('a queued message can be taken out as soon as the turn has stopped, and another right after it', async () => {
  const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  await service.prompt(sessionId, 'SCENARIO_HOLD a long turn', []);
  await held();
  for (const text of ['edit me', 'me too', 'keep me']) await service.prompt(sessionId, text, []);
  // The window offers "Edit" from here on, while the stop still puts the queue back.
  const settled = waitForEvent(sessionId, 'agent_settled');
  const stopped = service.abort(sessionId);
  await settled;
  const taken = await Promise.all(['edit me', 'me too'].map((text) => service.dequeue(sessionId, text, 'steer')));
  await stopped;
  assert.deepEqual(taken, [{ removed: true, error: null }, { removed: true, error: null }]);
  assert.deepEqual((await service.open(sessionId)).queued, { steering: ['keep me'], followUp: [] });
  server.release();
  await service.delete([sessionId]);
});

test('a message moved while the turn ends is still answered, unless the user stopped the turn', async () => {
  for (const stopped of [false, true]) {
    const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
    await service.prompt(sessionId, 'SCENARIO_HOLD a long turn', []);
    await held();
    await service.prompt(sessionId, 'late', []);
    const proc = service.processOf(sessionId)!;
    const request = proc.request.bind(proc);
    proc.request = async (type, fields, timeoutMs) => {
      const result = await request(type, fields, timeoutMs);
      if (type === 'clear_queue') {
        const settled = waitForEvent(sessionId, 'agent_settled');
        if (stopped) await service.abort(sessionId);
        server.release();
        await settled;
      }
      return result;
    };
    await service.setQueueMode(sessionId, 'late', 'followUp');
    if (stopped) {
      assert.equal(proc.streaming, false);
      assert.deepEqual(proc.queued, { steering: [], followUp: ['late'] });
    } else {
      await held();
      const settled = waitForEvent(sessionId, 'agent_settled');
      server.release();
      await settled;
      assert.deepEqual(messagesOf((await service.entries(sessionId)).entries).map((m) => m.role).filter((r) => r !== 'system'), ['user', 'assistant', 'user', 'assistant']);
    }
    await service.delete([sessionId]);
  }
});

test('the idle policy never stops a running turn, parks unsaved sessions, and can be switched off', async () => {
  const held = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const fresh = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const settled = waitForEvent(held.sessionId, 'agent_settled');
  await service.prompt(held.sessionId, 'SCENARIO_HOLD a long turn', []);
  for (let i = 0; i < 200 && server.held === 0; i++) await sleep(25);
  assert.equal(server.held, 1);
  clock.advance(120 * 60_000);
  await service.sweepIdle();
  assert.equal(service.status(held.sessionId), 'streaming', 'a running turn is not stopped');
  assert.equal(service.status(fresh.sessionId), 'stopped', 'an idle unsaved session is stopped');
  const parked = service.list().find((s) => s.id === fresh.sessionId);
  assert.equal(parked?.persisted, false, 'and still listed');
  assert.equal(parked?.status, 'stopped');
  server.release();
  await settled;
  // The settle refreshes pi's state; a pending request also counts as busy.
  for (let i = 0; i < 200 && (service.processOf(held.sessionId)?.client.pending ?? 0) > 0; i++) await sleep(10);
  clock.advance(16 * 60_000);
  await service.sweepIdle();
  assert.equal(service.status(held.sessionId), 'stopped', 'stopped once the turn settled and the timeout passed');

  const state = await service.state(fresh.sessionId);
  assert.equal(state.sessionId, fresh.sessionId, 'the unsaved session restarts with its id');
  await settings.update({ idleStopMinutes: 0 });
  service.armIdle();
  clock.advance(24 * 60 * 60_000);
  await service.sweepIdle();
  assert.equal(service.status(fresh.sessionId), 'idle', 'never stops with the timeout off');
  await settings.update({ idleStopMinutes: 15 });
  await service.close(fresh.sessionId);
  assert.equal(service.list().some((s) => s.id === fresh.sessionId), false, 'closing forgets an unsaved session');
});

test('branching: clone under the last reply, fork at a user message with prefill', async () => {
  const { entries, leafId } = await service.entries(editId);
  const messages = entries.filter((e) => e.type === 'message') as Array<{ id: string; message: { role: string } }>;
  const lastAssistant = [...messages].reverse().find((e) => e.message.role === 'assistant')!;
  const replaced = service.waitFor('session.replaced');
  const clone = await service.fork(editId, lastAssistant.id);
  assert.equal(clone.mode, 'clone');
  assert.notEqual(clone.sessionId, editId);
  assert.deepEqual(await replaced, { previousId: editId, sessionId: clone.sessionId, reason: 'clone' });
  assert.equal(clone.leafId, leafId, 'the clone keeps the whole branch');
  await index.refresh();
  assert.equal(index.get(clone.sessionId)?.parentId, editId);
  assert.ok(existsSync(path.join(sessionDataDir(harness.paths.sessionsDir, editId), 'checkpoints')), 'blobs in the session\'s data folder');

  const user = messages.find((e) => e.message.role === 'user')!;
  const fork = await service.fork(clone.sessionId, user.id);
  assert.equal(fork.mode, 'fork');
  assert.equal(fork.prefill, 'SCENARIO_EDIT create and edit hello.txt');
  assert.ok(!fork.entries.some((e) => e.id === user.id), 'the fork ends before the user message');
  // pi writes branches next to the current file: every transcript stays flat in the sessions folder.
  for (const id of [editId, clone.sessionId, fork.sessionId]) assert.equal(path.dirname((await service.state(id)).sessionFile!), harness.paths.sessionsDir, id);
});

test('a branch still reverts what was edited before it, once the sessions it was made from are deleted', async () => {
  const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' });
  const settled = waitForEvent(sessionId, 'agent_settled');
  await service.prompt(sessionId, 'SCENARIO_EDIT create and edit hello.txt', []);
  await settled;
  const { leafId } = await service.entries(sessionId);
  const branch = await service.fork(sessionId, leafId!);
  await service.delete([sessionId]);
  const second = await service.fork(branch.sessionId, leafId!);
  await service.delete([branch.sessionId]);
  const [, edit] = await checkpoints.list(second.sessionId);
  assert.deepEqual(await checkpoints.content(second.sessionId, edit!.id), { text: 'hello world\n', binary: false, existed: true });
  assert.deepEqual(await checkpoints.revert(second.sessionId, [edit!.id], false), []);
  assert.equal(await readFile(path.join(project, 'hello.txt'), 'utf8'), 'hello world\n');
  await service.delete([second.sessionId]);
  assert.equal(existsSync(sessionDataDir(harness.paths.sessionsDir, second.sessionId)), false);
});

test('an Agent settings change restarts running pi processes; calls wait for the restart', async () => {
  const proc = host.processes.find((p) => p.phase === 'ready' && !p.stopping)!;
  const id = proc.sessionId!;
  await settings.updateAgent({ maxRetries: 4 });
  const state = await service.state(id);
  assert.equal(state.sessionId, id);
  assert.notEqual(service.processOf(id), proc, 'a new process runs the session');
  assert.equal(proc.phase, 'exited');
  assert.equal(JSON.parse(await readFile(path.join(harness.paths.agentDir, 'settings.json'), 'utf8')).retry.maxRetries, 4);
  await settings.updateAgent(null);
  await service.state(id);
});

test('a restart that brings a model its thinking levels gives it the default effort, not the clamped off', async () => {
  const models = path.join(harness.paths.agentDir, 'models.json');
  const before = await readFile(models, 'utf8');
  await settings.update({ defaultEffort: 'high' });
  const { sessionId, state } = await service.create(project, { model: 'opencode-go/nc-test', effort: 'high' });
  assert.equal(state.thinkingLevel, 'off', 'no levels yet');
  await writeFile(models, fakeModelsJson(server.url, { reasoning: true }));
  await service.restartAll();
  assert.equal((await service.state(sessionId)).thinkingLevel, 'high');
  await writeFile(models, before);
  await service.restartAll();
  await service.delete([sessionId]);
});

test('a changed model keeps the chosen effort, also past a model without levels', async () => {
  apiKey = 'test-key-not-real';
  const models = path.join(harness.paths.agentDir, 'models.json');
  const before = await readFile(models, 'utf8');
  const three = JSON.parse(fakeModelsJson(server.url, { reasoning: true }));
  const list = three.providers['opencode-go'].models;
  list.push({ ...list[0], id: 'nc-second' }, { ...JSON.parse(before).providers['opencode-go'].models[0], id: 'nc-plain' }, { ...list[0], id: 'nc-max', thinkingLevelMap: { off: 'none', minimal: null, low: null, medium: null, high: null, max: 'max' } });
  await writeFile(models, JSON.stringify(three));
  await settings.update({ defaultEffort: 'high' });
  const { sessionId } = await service.create(project, { model: 'opencode-go/nc-test' });
  await service.setEffort(sessionId, 'low');
  const settled = waitForEvent(sessionId, 'agent_settled');
  await service.prompt(sessionId, 'hello', []);
  await settled;
  const levels: string[] = [];
  for (const id of ['nc-second', 'nc-plain', 'nc-test']) levels.push((await service.setModel(sessionId, `opencode-go/${id}`)).thinkingLevel);
  assert.deepEqual(levels, ['low', 'off', 'low']);
  await service.setModel(sessionId, 'opencode-go/nc-plain');
  await service.restartAll();
  assert.equal((await service.setModel(sessionId, 'opencode-go/nc-second')).thinkingLevel, 'low', 'a restart between them changes nothing');
  const { entries } = await service.entries(sessionId);
  assert.deepEqual(entries.flatMap((e) => (e.type === 'thinking_level_change' ? [e['thinkingLevel']] : [])).slice(0, 4), ['high', 'low', 'off', 'low'], 'and no level nobody chose');
  const [asked, reply] = entries.filter((e) => e.type === 'message' && ['user', 'assistant'].includes(messagesOf([e])[0]!.role));
  await index.refresh();
  for (const entry of [reply!, asked!]) {
    const branch = await service.fork(sessionId, entry.id);
    assert.deepEqual([branch.state.model?.id, branch.state.thinkingLevel], ['nc-second', 'low'], 'a branch goes on with what was picked');
    await service.delete([branch.sessionId]);
  }
  const through = async (...ids: string[]) => {
    const out: string[] = [];
    for (const id of ids) out.push((await service.setModel(sessionId, `opencode-go/${id}`)).thinkingLevel);
    return out;
  };
  assert.deepEqual(await through('nc-max', 'nc-second'), ['max', 'low'], 'a level only the model in between has is not taken along');
  await service.setModel(sessionId, 'opencode-go/nc-max');
  await service.setEffort(sessionId, 'off');
  assert.deepEqual(await through('nc-plain', 'nc-max'), ['off', 'off'], 'off that was chosen stays');
  await service.setModel(sessionId, 'opencode-go/nc-second');
  await service.setEffort(sessionId, 'low');
  await Promise.all([service.setModel(sessionId, 'opencode-go/nc-test'), service.setEffort(sessionId, 'high')]);
  assert.equal((await service.state(sessionId)).thinkingLevel, 'high', 'an effort picked while the model changes stays');
  await writeFile(models, before);
  await service.restartAll();
  await service.delete([sessionId]);
});

test('delete stops sessions and removes their files; a folder of a session without one goes with its last session; unsaved ones just vanish', async () => {
  apiKey = 'test-key-not-real';
  const noFolder = await service.createNoFolder({ model: 'opencode-go/nc-test', effort: 'off' });
  const noFolderId = noFolder.sessionId;
  const noFolderCommands = await service.commands(noFolderId);
  for (const name of ['code-review', 'simplify', 'security-review', 'batch']) assert.ok(noFolderCommands.some((c) => c.name === name), `${name} is offered without a folder too`);
  const settled = waitForEvent(noFolderId, 'agent_settled');
  await service.prompt(noFolderId, 'hello', []);
  await settled;
  await index.refresh();
  const saved = index.get(noFolderId);
  assert.ok(saved && existsSync(saved.file), 'the session is saved');
  // A branch runs in the session's own folder.
  const { entries } = await service.entries(noFolderId);
  const reply = [...entries].reverse().find((e) => e.type === 'message' && (e as { message: { role: string } }).message.role === 'assistant')!;
  const branchId = (await service.fork(noFolderId, reply.id)).sessionId;
  await index.refresh();
  const branch = index.get(branchId);
  assert.ok(branch && samePath(branch.cwd, saved.cwd), 'the branch shares the folder');
  const branchFile = branch.file;
  const branchProc = service.processOf(branchId);
  await service.delete([branchId]);
  assert.equal(existsSync(branchFile), false, 'branch file deleted');
  assert.equal(existsSync(saved.cwd), true, 'the folder stays while a session still uses it');
  if (branchProc) assert.equal(branchProc.phase, 'exited', 'pi stopped');

  const dataDir = sessionDataDir(harness.paths.sessionsDir, noFolderId);
  await mkdir(path.join(dataDir, 'subagents'), { recursive: true });
  await writeFile(path.join(dataDir, 'tasks.json'), '{}');
  const unsaved = (await service.create(project, { model: 'opencode-go/nc-test', effort: 'off' })).sessionId;
  assert.ok(service.list().some((s) => s.id === unsaved && !s.persisted));
  await service.delete([noFolderId, unsaved, 'not-a-session']);
  assert.equal(existsSync(saved.file), false, 'session file deleted');
  assert.equal(existsSync(dataDir), false, 'its data folder too');
  assert.equal(existsSync(saved.cwd), false, 'the folder is deleted with its last session');
  assert.equal(index.get(noFolderId), undefined);
  assert.deepEqual(service.list().filter((s) => s.id === noFolderId || s.id === unsaved || s.id === branchId), []);
  assert.ok(existsSync(project), 'a project folder is never touched');
});

test('worktrees: the first prompt moves a session into its own worktree only when asked, on any branch', async () => {
  apiKey = 'test-key-not-real';
  const repo = await realpath(await makeRepo(path.join(tmp, 'repo')));
  const model = { model: 'opencode-go/nc-test', effort: 'off' as const };
  const start = async (requested: boolean, text: string) => {
    const id = (await service.create(repo, model)).sessionId;
    const settled = waitForEvent(id, 'agent_settled');
    await service.prompt(id, text, [], { worktree: requested });
    await settled;
    await index.refresh();
    return id;
  };

  const inPlace = await start(false, 'hello in place');
  assert.ok(samePath(index.get(inPlace)?.cwd ?? '', repo), 'on the default branch without the toggle the session works in place');

  const requests = server.requests.length;
  const asked = await start(true, 'Fix the login form');
  const saved = index.get(asked)!;
  assert.match(saved.cwd, /[\\/]worktrees[\\/]fix-the-login-form-[0-9a-f]{6}$/);
  assert.ok(isPathInside(harness.paths.worktreesDir, saved.cwd), 'the worktree lives in the data folder');
  assert.equal(gitSync(saved.cwd, 'branch', '--show-current'), `nullcode/${path.basename(saved.cwd)}`);
  assert.equal(gitSync(repo, 'status', '--porcelain'), '', 'the repository shows nothing new');
  const listed = service.list().find((x) => x.id === asked)!;
  assert.ok(samePath(listed.project, repo), listed.project);
  assert.deepEqual([listed.cwd, listed.worktree], [saved.cwd, { root: saved.cwd, branch: `nullcode/${path.basename(saved.cwd)}` }]);
  const system = JSON.stringify(server.requests.slice(requests).map((r) => r.messages.find((m) => m.role === 'system')));
  assert.match(system, /You work in a git worktree of your own/, 'the agent is told');
  // A later prompt stays in the worktree; the session restarts there from its file.
  await service.close(asked);
  const again = waitForEvent(asked, 'agent_settled');
  await service.prompt(asked, 'and now?', [], { worktree: true });
  await again;
  assert.equal(service.processOf(asked)?.state?.sessionFile, saved.file);

  // Two first prompts sent together make one worktree.
  const both = (await service.create(repo, model)).sessionId;
  const bothSettled = waitForEvent(both, 'agent_settled');
  // The second may meet pi before it reports streaming (busy): only the worktree count matters here.
  await Promise.allSettled([service.prompt(both, 'twice one', [], { worktree: true }), service.prompt(both, 'twice two', [], { worktree: true })]);
  await bothSettled;
  assert.equal((await readdir(harness.paths.worktreesDir)).filter((n) => n.startsWith('twice-')).length, 2, 'one worktree folder and its record');

  gitSync(repo, 'switch', '-q', '-c', 'feat/other-agent');
  const shared = await start(false, 'same branch');
  assert.ok(samePath(index.get(shared)?.cwd ?? '', repo), 'on another branch too, a session without the toggle works in place');
  const other = await start(true, 'another task');
  assert.match(index.get(other)!.cwd, /[\\/]worktrees[\\/]another-task-[0-9a-f]{6}$/);
  assert.equal(gitSync(repo, 'branch', '--show-current'), 'feat/other-agent', 'the checkout keeps its branch');

  // Outside a repository the toggle has nothing to do: the session works in place.
  await mkdir(path.join(tmp, 'not-a-repo'));
  const plain = await realpath(path.join(tmp, 'not-a-repo'));
  const id = await (async () => {
    const sid = (await service.create(plain, model)).sessionId;
    const settled = waitForEvent(sid, 'agent_settled');
    await service.prompt(sid, 'x', [], { worktree: true });
    await settled;
    await index.refresh();
    return sid;
  })();
  assert.ok(samePath(index.get(id)?.cwd ?? '', plain));

  // Deleting the last session of a clean worktree removes it; its branch has no new commits, so it goes too.
  const otherDir = index.get(other)!.cwd;
  await service.delete([other, id]);
  assert.equal(existsSync(otherDir), false);
  assert.equal(gitSync(repo, 'branch', '--list', `nullcode/${path.basename(otherDir)}`), '');
  // One with uncommitted work goes too, with its branch: deleting the session gives the work up.
  await writeFile(path.join(saved.cwd, 'wip.txt'), 'x');
  const branch = (await service.fork(asked, (await service.entries(asked)).leafId!)).sessionId;
  await index.refresh();
  assert.equal((await service.worktreeLoss([asked])).files, false, 'its branch keeps the worktree');
  assert.deepEqual(await service.worktreeLoss([asked, branch]), { files: true, commits: false, unknown: false });
  await service.delete([branch]);
  await service.delete([asked]);
  assert.equal(existsSync(saved.cwd), false, 'a worktree with changes is removed');
  assert.equal(gitSync(repo, 'branch', '--list', `nullcode/${path.basename(saved.cwd)}`), '');

  // The startup sweep removes worktrees no session uses, in any state; those of sessions stay.
  const orphan = await new WorktreeStore(harness.paths.worktreesDir).add(repo, repo, 'orphan-0f0f0f', 'main');
  await writeFile(path.join(orphan, 'wip.txt'), 'x');
  const used = index.get(both)!.cwd;
  await service.sweepWorktrees();
  assert.equal(existsSync(orphan), false, 'the orphan is removed');
  assert.ok(existsSync(used), 'a session\'s worktree stays');
  gitSync(repo, 'switch', '-q', 'main');
});

test('restartAll keeps sessions and shutdown leaves no processes', async () => {
  // Processes, not pids: Windows may give the pid of an exited process to a new one.
  const old = host.processes;
  const before = old.map((p) => p.sessionId);
  await service.restartAll();
  assert.deepEqual(host.processes.map((p) => p.sessionId).sort(), before.sort());
  for (const p of old) assert.equal(p.phase, 'exited', `old pid ${p.child.pid} gone after restart`);
  const current = host.processes;
  await service.shutdown();
  assert.equal(host.processes.length, 0);
  for (const p of current) assert.equal(p.phase, 'exited', `pid ${p.child.pid} gone after shutdown`);
});

// Last: every pi process of this file has exited, so the log is complete.
test('with PI_OFFLINE, pi connects only to the model server through every scenario above', async () => {
  const seen = [...new Set((await readFile(netLog, 'utf8')).split('\n').filter(Boolean))];
  const { hostname, port } = new URL(server.url);
  const model = `connect ${hostname}:${port}`;
  assert.ok(seen.includes(model), 'the hook saw the model requests');
  assert.deepEqual(seen.filter((line) => line !== model && line !== `lookup ${hostname}`), []);
});
