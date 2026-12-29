/** Restarts, moves and compactions of sessions against the real pi, at the moments they could lose something. */
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { FileService } from '../src/main/files.ts';
import { DEFAULT_TIMEOUTS_MS } from '../src/main/pi/rpc-client.ts';
import { storedKeyEnv, type EventMap } from '../src/shared/api.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { messagesOf } from './helpers/entries.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { makeRepo } from './helpers/git.ts';
import { INTERRUPTED_ENTRY } from '../src/shared/session-data.ts';
import { killPi, settledTurn, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Before `tempDir`: hooks run in this order, and Windows does not remove the folder while a pi runs in it.
after(async () => {
  server?.release();
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-restarts-');
let server: FakeServer;
let harness: Harness;
let project = '';
let key = 'old-key';
let holdSummaries = false;
/** The last message of each request; null for a summary. */
const asked: Array<string | null> = [];

before(async () => {
  server = await startFakeOpenAI(async (req, reply) => {
    const last = messageText(req.messages.at(-1)?.content);
    const summary = req.tools.length === 0;
    asked.push(summary ? null : last);
    if (summary && holdSummaries) await reply.hold();
    if (last === 'COMMAND') return reply.call('bash', { command: 'sleep 30' });
    if (last === 'SHORT COMMAND') return reply.call('bash', { command: 'sleep 1' });
    if (last === 'BACKGROUND') return reply.call('bash', { command: 'echo start; sleep 2; echo done', background: true });
    reply.text(summary ? '## Goal\nsummary' : 'word '.repeat(50));
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => key });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = await realpath(await makeRepo(path.join(tmp, 'project')));
});

const row = (id: string) => harness.service.list().find((s) => s.id === id);

async function turn(id: string, text: string, move: { worktree?: boolean; sandbox?: boolean } = {}): Promise<void> {
  await settledTurn(harness, id, text, move);
  await harness.index.refresh();
}

const userEntries = async (id: string) => (await harness.service.entries(id)).entries.filter((e) => e.type === 'message' && messagesOf([e])[0]!.role === 'user');

/** Runs `during` while the session's summary request is held. */
async function whileCompacting(id: string, start: () => Promise<unknown>, during: () => Promise<void>): Promise<void> {
  holdSummaries = true;
  const started = start();
  started.catch(() => {});
  try {
    await until(() => server.held === 1 && harness.service.processOf(id)?.compacting === true, 'the held summary');
    await during();
  } finally {
    holdSummaries = false;
    server.release();
  }
  await started;
}

test('an unsaved session keeps its name when it is parked, restarted and moved', async () => {
  const { service, settings } = harness;
  const { sessionId } = await service.create(project);
  await service.rename(sessionId, 'My name');
  const { sessionId: crashed } = await service.create(project);
  await service.rename(crashed, 'Parked');
  const gone = service.waitFor('pi.crashed', (p) => p.sessionId === crashed);
  service.processOf(crashed)!.child.kill();
  await gone;
  assert.deepEqual([row(crashed)?.name, row(crashed)?.title, row(crashed)?.status], ['Parked', 'Parked', 'stopped']);

  const proc = service.processOf(sessionId);
  await settings.updateAgent({ maxRetries: 4 });
  await until(() => !!service.processOf(sessionId) && service.processOf(sessionId) !== proc && service.status(sessionId) === 'idle', 'the restart');
  assert.equal(row(sessionId)?.name, 'My name');
  await turn(sessionId, 'first message', { worktree: true });
  assert.equal(row(sessionId)?.persisted, true);
  assert.equal(row(sessionId)?.name, 'My name');
  assert.ok(row(sessionId)?.worktree);
});

test('a branch from the first message moves when asked to, and keeps its parent', async () => {
  const { service } = harness;
  const { sessionId } = await service.create(project);
  await turn(sessionId, 'hello one');
  const [first] = await userEntries(sessionId);
  const branch = await service.fork(sessionId, first!.id);
  await assert.rejects(service.prompt(branch.sessionId, 'edited', [], { sandbox: true }), /no Docker in this test/, 'never on the host instead');
  await turn(branch.sessionId, 'edited', { worktree: true });
  assert.ok(row(branch.sessionId)?.worktree);
  assert.equal(row(branch.sessionId)?.persisted, true);
  assert.equal(row(branch.sessionId)?.parentId, sessionId);
});

test('a session that cannot start is announced as stopped', async () => {
  const { service } = harness;
  const dir = path.join(tmp, 'gone');
  await mkdir(dir);
  const { sessionId } = await service.create(dir);
  await turn(sessionId, 'hi');
  await service.close(sessionId);
  await rm(dir, { recursive: true });
  const statuses: string[] = [];
  const off = service.on('session.status', (p: EventMap['session.status']) => { if (p.sessionId === sessionId) statuses.push(p.status); });
  await assert.rejects(service.open(sessionId), /no longer exists/);
  assert.ok((await service.saved(sessionId)).entries.length > 0, 'its chat can still be read');
  off();
  assert.deepEqual(statuses, ['starting', 'stopped']);
});

test('a key changed while pi starts reaches that session', async () => {
  const { service, settings, host } = harness;
  const known = new Set(host.processes);
  const creating = service.create(project);
  await until(() => host.processes.some((p) => !known.has(p)), 'the starting pi');
  key = 'new-key';
  // As a changed key does, it restarts every process.
  await settings.updateAgent({ maxRetries: 5 });
  const { sessionId } = await creating;
  await until(() => service.processOf(sessionId)?.options.env[storedKeyEnv('opencode-go')] === 'new-key', 'the restart with the new key');
  await until(() => service.status(sessionId) === 'idle', 'the session');
  const before = server.requests.length;
  await turn(sessionId, 'x');
  assert.equal(server.requests[before]!.authorization, 'Bearer new-key');
});

test('a settings change lets a prompt pi still prepares go through, then restarts pi', async () => {
  const { service, settings, mcp } = harness;
  // pi waits a while for a server that never answers before it takes the prompt.
  await mcp.import(JSON.stringify({ mcpServers: { slow: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] } } }));
  const { sessionId } = await service.create(project);
  await until(() => !service.processOf(sessionId)!.client.busy, 'an idle pi');
  const proc = service.processOf(sessionId)!;
  const settled = service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'agent_settled', 30_000);
  const sent = service.prompt(sessionId, 'message', []);
  await until(() => proc.client.pending > 0, 'the sent prompt');
  await settings.updateAgent({ maxRetries: 6 });
  assert.equal((await sent).disposition, 'started');
  await settled;
  await until(() => !!service.processOf(sessionId) && service.processOf(sessionId) !== proc && service.status(sessionId) === 'idle', 'the pending restart');
  assert.equal((await userEntries(sessionId)).length, 1);
  await mcp.remove('slow');
});

test('a request that ends without a turn lets the pending restart run', async () => {
  const { service, settings } = harness;
  const { sessionId } = await service.create(project);
  await until(() => !service.processOf(sessionId)!.client.busy, 'an idle pi');
  const proc = service.processOf(sessionId)!;
  const request = proc.request('get_commands', {});
  await service.restartAll();
  assert.equal((await request).ok, true, 'answered by the process it was sent to');
  await until(() => !!service.processOf(sessionId) && service.processOf(sessionId) !== proc, 'the pending restart');
  await settings.updateAgent(null);
});

test('/compact refuses branching, and holds back the results of background work', async () => {
  const { service, settings } = harness;
  await settings.updateAgent({ keepRecentTokens: 10 });
  const { sessionId } = await service.create(project);
  await turn(sessionId, 'aaa '.repeat(200));
  await turn(sessionId, 'bbb '.repeat(200));
  await turn(sessionId, 'BACKGROUND');
  const proc = service.processOf(sessionId)!;
  const [first] = await userEntries(sessionId);
  let mark = 0;
  await whileCompacting(sessionId, () => service.compact(sessionId), async () => {
    mark = asked.length;
    await assert.rejects(service.fork(sessionId, first!.id), /wait for the compaction/);
    assert.ok(proc.processes.some((p) => p.status === 'running'), 'the process ends during the compaction');
    await until(() => proc.processes.every((p) => p.status !== 'running'), 'the end of the background process');
    // The extension reports the end to the window and to the session together; a turn would ask the model at once.
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(asked.length, mark, 'no turn on the uncompacted history');
  });
  await until(() => asked.slice(mark).some((text) => text?.includes('<background_result')), 'the turn after the compaction');
  await until(() => service.status(sessionId) === 'idle', 'its end');
  assert.equal(asked.slice(mark).filter((text) => text?.includes('<background_result')).length, 1);
});

test('a message sent during /compact waits in the queue and is answered after it, unless the user stops the compaction', async () => {
  const { service, settings } = harness;
  await settings.updateAgent({ keepRecentTokens: 10 });
  for (const stopped of [false, true]) {
    const { sessionId } = await service.create(project);
    await turn(sessionId, 'aaa '.repeat(200));
    await turn(sessionId, 'bbb '.repeat(200));
    const proc = service.processOf(sessionId)!;
    const mark = asked.length;
    const compacted = whileCompacting(sessionId, () => service.compact(sessionId), async () => {
      for (const text of ['meanwhile', 'and more']) assert.equal((await service.prompt(sessionId, text, [])).disposition, 'queued');
      assert.deepEqual(proc.queued, { steering: ['meanwhile', 'and more'], followUp: [] });
      if (stopped) await service.abort(sessionId);
    });
    if (stopped) await assert.rejects(compacted, /cancelled/);
    else await compacted;
    if (stopped) {
      await until(() => service.status(sessionId) === 'idle', 'the stopped session');
      assert.deepEqual(proc.queued, { steering: ['meanwhile', 'and more'], followUp: [] }, 'they go with the next message, as after a stopped turn');
      assert.equal(asked.slice(mark).filter((text) => text !== null).length, 0);
      await turn(sessionId, 'next');
    }
    await until(async () => service.status(sessionId) === 'idle' && proc.queued.steering.length === 0 && messagesOf((await service.entries(sessionId)).entries).at(-1)?.role === 'assistant', 'the answer');
    const users = messagesOf((await service.entries(sessionId)).entries).filter((m) => m.role === 'user').map((m) => messageText(m.content));
    assert.deepEqual(users.slice(2).toSorted(), stopped ? ['and more', 'meanwhile', 'next'] : ['and more', 'meanwhile']);
  }
  await settings.updateAgent(null);
});

test('/compact during a command leaves a queued message out of the stopped turn and answers it afterwards', async () => {
  const { service, settings } = harness;
  await settings.updateAgent({ keepRecentTokens: 10 });
  const { sessionId } = await service.create(project);
  await turn(sessionId, 'aaa '.repeat(200));
  await turn(sessionId, 'bbb '.repeat(200));
  const running = service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'tool_execution_start', 30_000);
  await service.prompt(sessionId, 'COMMAND', []);
  await running;
  assert.equal((await service.prompt(sessionId, 'waits', [])).disposition, 'queued');
  await whileCompacting(sessionId, () => service.compact(sessionId), async () => {
    assert.deepEqual(service.processOf(sessionId)!.queued, { steering: ['waits'], followUp: [] });
  });
  await until(async () => service.status(sessionId) === 'idle' && messagesOf((await service.entries(sessionId)).entries).at(-1)?.role === 'assistant' && asked.at(-1) === 'waits', 'the answer');
  assert.deepEqual((await userEntries(sessionId)).map((e) => messageText(messagesOf([e])[0]!.content)).slice(2), ['COMMAND', 'waits']);
  await settings.updateAgent(null);
});

test('a prompt waits for the compaction pi makes before it', async () => {
  const { service, settings } = harness;
  await settings.updateAgent({ compactionEnabled: false, keepRecentTokens: 10 });
  const { sessionId } = await service.create(project);
  await turn(sessionId, 'aaa '.repeat(200));
  await turn(sessionId, 'bbb '.repeat(200));
  const before = service.processOf(sessionId);
  await settings.updateAgent({ compactionEnabled: true, reserveTokens: 262_144 - 100 });
  await until(() => !!service.processOf(sessionId) && service.processOf(sessionId) !== before && service.status(sessionId) === 'idle', 'the restart');
  const limit = DEFAULT_TIMEOUTS_MS.prompt!;
  DEFAULT_TIMEOUTS_MS.prompt = 1000;
  try {
    await whileCompacting(sessionId, () => service.prompt(sessionId, 'third', []), () => new Promise((resolve) => setTimeout(resolve, 1500)));
  } finally {
    DEFAULT_TIMEOUTS_MS.prompt = limit;
  }
  await until(() => service.status(sessionId) === 'idle', 'the turn');
  const users = messagesOf((await service.entries(sessionId)).entries).filter((m) => m.role === 'user');
  assert.equal(messageText(users.at(-1)!.content), 'third');
  await settings.updateAgent(null);
});

test('stopping a command, or quitting during it, leaves a queued message unsent', async () => {
  const { service, host } = harness;
  for (const quit of [false, true]) {
    const { sessionId } = await service.create(project);
    const users = async () => messagesOf((await service.entries(sessionId)).entries).filter((m) => m.role === 'user').map((m) => messageText(m.content));
    const running = service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'tool_execution_start', 30_000);
    await service.prompt(sessionId, 'COMMAND', []);
    await running;
    assert.equal((await service.prompt(sessionId, 'waits', [])).disposition, 'queued');
    const proc = service.processOf(sessionId)!;
    if (quit) await host.stop(proc);
    else await service.abort(sessionId);
    assert.deepEqual(proc.queued, { steering: ['waits'], followUp: [] });
    await harness.index.refresh();
    assert.deepEqual(await users(), ['COMMAND']);
    const last = messagesOf((await service.entries(sessionId)).entries).at(-1) as { stopReason?: string };
    assert.equal(last.stopReason, 'aborted');
    if (quit) continue;
    await turn(sessionId, 'next');
    assert.deepEqual((await users()).toSorted(), ['COMMAND', 'next', 'waits']);
  }
});

test('queued messages with the same text keep their own pictures when the turn is stopped', async () => {
  const { service } = harness;
  const { sessionId } = await service.create(project);
  const running = service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'tool_execution_start', 30_000);
  await service.prompt(sessionId, 'COMMAND', []);
  await running;
  const pictures = ['iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='];
  for (const picture of pictures) {
    // Pasted screenshots all have one name.
    await writeFile(path.join(project, 'image.png'), Buffer.from(picture, 'base64'));
    assert.equal((await service.prompt(sessionId, '', [{ kind: 'file', path: 'image.png' }])).disposition, 'queued');
  }
  await service.abort(sessionId);
  await turn(sessionId, 'next');
  const images = messagesOf((await service.entries(sessionId)).entries).flatMap((m) => (m.role === 'user' && Array.isArray(m.content) ? m.content : [])).flatMap((c) => (c.type === 'image' ? [c.data] : []));
  assert.deepEqual(images, pictures);
  await rm(path.join(project, 'image.png'));
});

test('a turn cut off by a crash is marked once when its session starts again', async () => {
  const { service } = harness;
  const marks = async (id: string) => (await service.open(id)).entries.filter((e) => e.type === 'custom' && e['customType'] === INTERRUPTED_ENTRY).length;
  const { sessionId } = await service.create(project);
  await turn(sessionId, 'hello');
  await killPi(harness, sessionId);
  assert.equal(await marks(sessionId), 0, 'an answered turn is whole');
  const running = service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'tool_execution_start', 30_000);
  await service.prompt(sessionId, 'COMMAND', []);
  await running;
  await killPi(harness, sessionId);
  assert.equal(await marks(sessionId), 1);
  await killPi(harness, sessionId);
  assert.equal(await marks(sessionId), 1);
});

test('a branch that ends inside a turn of its parent is not marked as cut off', async () => {
  const { service } = harness;
  const { sessionId: parent } = await service.create(project);
  const running = service.waitFor('pi.event', (p) => p.sessionId === parent && p.event.type === 'tool_execution_start', 30_000);
  const settled = service.waitFor('pi.event', (p) => p.sessionId === parent && p.event.type === 'agent_settled', 30_000);
  await service.prompt(parent, 'SHORT COMMAND', []);
  await running;
  assert.equal((await service.prompt(parent, 'steered', [])).disposition, 'queued');
  await settled;
  const { sessionId: branch } = await service.fork(parent, (await userEntries(parent))[1]!.id);
  await killPi(harness, branch);
  const { entries } = await service.open(branch);
  assert.equal(messagesOf(entries).at(-1)?.role, 'toolResult');
  assert.equal(entries.some((e) => e.type === 'custom' && e['customType'] === INTERRUPTED_ENTRY), false);
});

test('uploads are given up only once pi has the prompt', async (t) => {
  const { service } = harness;
  const { sessionId } = await service.create(project);
  const proc = service.processOf(sessionId)!;
  let taken = 0;
  t.mock.method(FileService.prototype, 'buildPrompt', async (message: string) => ({ message, images: [], taken: () => { taken++; } }));
  const refused = t.mock.method(proc, 'prompt', async () => ({ ok: false, error: { code: 'pi-error', message: 'refused' } }));
  await assert.rejects(service.prompt(sessionId, 'read it', []), /refused/);
  assert.equal(taken, 0);
  refused.mock.restore();
  await turn(sessionId, 'read it');
  assert.equal(taken, 1);
});

test('a branch that was restarted before its first save keeps its parent, also in the next run of the app', async () => {
  const { sessionId: parent } = await harness.service.create(project);
  await turn(parent, 'first');
  const entry = (await userEntries(parent))[0]!;
  const { sessionId: child } = await harness.service.fork(parent, entry.id);
  await turn(child, 'moved', { worktree: true });
  assert.equal(row(child)?.parentId, parent);
  const saved = async () => JSON.parse(await readFile(harness.paths.branchesFile, 'utf8')) as Record<string, string>;
  await until(async () => (await saved().catch(() => null))?.[child] === parent, 'the branches file');
  await harness.service.delete([parent]);
  await until(async () => !(child in (await saved())), 'the deleted parent to be forgotten');
  assert.equal(row(child)?.parentId, null);
});

test('what was not sent outlives the app, with a branch that has no file; it goes with its session', async () => {
  const { service } = harness;
  const { sessionId: parent } = await service.create(project);
  await turn(parent, 'first');
  const { sessionId: branch } = await service.fork(parent, (await userEntries(parent))[0]!.id);
  const { sessionId: empty } = await service.create(project);
  service.setUnsent(null, { text: 'new task' });
  service.setUnsent(parent, { text: 'draft' });
  service.setUnsent(branch, { text: 'first, edited' });
  // After the text, which does not change again.
  await service.setModel(branch, 'opencode-go/nc-picked');
  await service.setEffort(branch, 'low');
  await service.rename(branch, 'named');
  await harness.close();
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => key });
  await harness.index.refresh();
  await harness.service.loadUnsent();
  assert.deepEqual(harness.service.unsent(), { '': { text: 'new task' }, [parent]: { text: 'draft' }, [branch]: { text: 'first, edited' } });
  assert.deepEqual([row(branch)?.parentId, row(branch)?.persisted, row(empty)], [parent, false, undefined]);
  assert.deepEqual([row(branch)?.model?.id, row(branch)?.thinkingLevel, row(branch)?.name], ['nc-picked', 'low', 'named']);
  assert.equal((await harness.service.open(branch)).entries.some((e) => e.type === 'message'), false);
  await turn(branch, 'first, edited');
  assert.equal(row(branch)?.persisted, true);
  await harness.service.delete([parent, branch]);
  harness.service.setUnsent(branch, { text: 'too late' });
  assert.deepEqual(harness.service.unsent(), { '': { text: 'new task' } });
});
