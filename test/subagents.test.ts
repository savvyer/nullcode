/**
 * The server tells the agents apart by the first user message of a request: `SA_*` is the session,
 * `CHILD*` a subagent, `GRAND` a subagent's subagent.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { savedRun, untold, untoldWithoutFile } from '../pi-package/extensions/saved-subagents.ts';
import { SubagentService } from '../src/main/subagents.ts';
import { GOES_ON } from '../src/shared/processes.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { eventMessage, parseEvent } from '../src/shared/extension-rpc.ts';
import { CODEMODE_TOOL, OUTPUT_RULE } from '../src/shared/tool-namespaces.ts';
import { depthFromEnv, isSnapshot, RESULT_MESSAGE, type SubagentSnapshot } from '../src/shared/subagents.ts';
import { samePath } from '../src/main/fs-util.ts';
import { subagentsDir } from '../src/main/session-paths.ts';
import { WorktreeStore } from '../src/main/worktrees.ts';
import { messagesOf } from './helpers/entries.ts';
import { gitSync, makeRepo } from './helpers/git.ts';
import { fakeModelsJson, namespaces, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { killPi, settledTurn, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

interface Req { who: 'session' | 'child' | 'grand'; tools: string[]; users: string[]; system: string; authorization: string | undefined }

// Registered before `tempDir`, whose removal is also an `after` hook: hooks run in order, and on
// Windows the folder cannot be removed while pi still has files in it open.
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-subagents-');
const requests: Req[] = [];
let server: FakeServer;
let harness: Harness;
let subagents: SubagentService;
let project = '';

async function answer(req: ScriptRequest, out: ScriptReply): Promise<void> {
  const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
  const first = users[0] ?? '';
  const who: Req['who'] = first.startsWith('GRAND') ? 'grand' : first.startsWith('CHILD') ? 'child' : 'session';
  requests.push({ who, tools: req.tools, users, system: req.system, authorization: req.authorization });
  const last = req.messages.at(-1);
  const lastText = messageText(last?.content);
  const toolTexts = req.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content));
  if (who === 'session') {
    const started = toolTexts.map((t) => /Started subagent (sa-[a-z0-9]+)/.exec(t)?.[1]).find(Boolean);
    if (last?.role === 'user' && lastText.startsWith('SA_BG')) out.call('subagent', { prompt: 'CHILD_HOLD do the thing', description: 'probe' });
    else if (last?.role === 'user' && lastText.startsWith('SA_NESTBG')) out.call('subagent', { prompt: 'CHILD_NESTBG', description: 'nest bg' });
    else if (last?.role === 'user' && lastText.startsWith('SA_CUTNEST')) out.call('subagent', { prompt: 'CHILD_CUTNEST', description: 'cut nest' });
    else if (last?.role === 'user' && lastText.startsWith('SA_NEST')) out.call('subagent', { prompt: 'CHILD_NEST', description: 'nest', background: false });
    else if (last?.role === 'user' && lastText.startsWith('SA_STOPME')) out.call('subagent', { prompt: 'CHILD_HOLD stop me', description: 'stop me' });
    else if (last?.role === 'user' && lastText.startsWith('SA_STOPTOOL')) out.call('subagent', { prompt: 'CHILD_HOLD stop by tool', description: 'stop by tool' });
    else if (last?.role === 'user' && lastText.startsWith('STOP ')) out.call('background_stop', { id: lastText.slice(5) });
    else if (last?.role === 'user' && lastText.startsWith('SA_SYNC')) out.call('subagent', { prompt: 'CHILD_HOLD sync', background: false });
    else if (last?.role === 'user' && lastText.startsWith('SA_RO')) out.call('subagent', { prompt: 'CHILD_RO look', tools: ['read', 'grep'], background: false });
    // pi leaves arguments this long out of the record of a script's calls.
    else if (last?.role === 'user' && lastText.startsWith('SA_BRIEF')) out.call('subagent', { prompt: `CHILD_RO ${'long '.repeat(2000)}`, background: false });
    else if (last?.role === 'user' && lastText.startsWith('SA_BADMODEL')) out.call('subagent', { prompt: 'CHILD_WT never', worktree: true, model: 'nowhere/none' });
    else if (last?.role === 'user' && lastText.startsWith('SA_WT')) out.call('subagent', { prompt: 'CHILD_WT write a file', description: 'wt edit', worktree: true, background: false });
    else if (last?.role === 'user' && lastText.startsWith('UPDATE')) out.call('subagent_send', { id: started, message: lastText });
    else if (last?.role === 'user' && lastText.startsWith('SA_QUICK')) out.call('subagent', { prompt: 'CHILD_QUICK' });
    else if (last?.role === 'tool' && first.startsWith('SA_QUICK')) {
      await out.hold();
      out.text('session goes on');
    } else if (lastText.includes('<subagent_result')) out.text(`GOT ${lastText}`);
    else out.text(last?.role === 'tool' ? `tool said: ${lastText}` : 'session idle');
  } else if (who === 'child' && first.startsWith('CHILD_HOLD')) {
    // Holds only its first request, so a continued run answers at once.
    if (toolTexts.length === 0 && users.length === 1) {
      await out.hold();
      out.call('bash', { command: 'echo hi' });
    } else out.text(`child saw: ${users.join(' | ')}`);
  } else if (who === 'child' && first.startsWith('CHILD_WT')) {
    if (toolTexts.length === 0) out.call('write', { path: 'from-child.txt', content: 'child\n' });
    else out.text('child wrote');
  } else if (who === 'child' && first.startsWith('CHILD_NESTBG')) {
    if (toolTexts.length === 0) out.call('subagent', { prompt: 'GRAND_HOLD task' });
    else if (lastText.includes('<subagent_result')) out.text(`child final after ${lastText.includes('grand done') ? 'grand' : '?'}`);
    else out.text('child waits');
  } else if (who === 'child' && first.startsWith('CHILD_CUTNEST')) {
    if (toolTexts.length === 0) out.call('subagent', { prompt: 'GRAND_WORK' });
    else out.text('child waits');
  } else if (first.startsWith('GRAND_WORK')) {
    if (toolTexts.length === 0) out.call('bash', { command: 'sleep 60' });
    else out.text('grand done');
  } else if (who === 'child' && first.startsWith('CHILD_NEST')) {
    if (toolTexts.length === 0) out.call('subagent', { prompt: 'GRAND task', background: false });
    else out.text(`child got: ${toolTexts[0]}`);
  } else if (first.startsWith('GRAND_HOLD')) {
    await out.hold();
    out.text('grand done');
  } else out.text('grand done');
}

before(async () => {
  server = await startFakeOpenAI(answer);
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  subagents = new SubagentService(() => [harness.paths.sessionsDir], (id) => harness.service.processOf(id), (id) => harness.service.ensure(id));
  project = path.join(tmp, 'project');
  await mkdir(project);
});

function snapshot(sessionId: string, match: (s: SubagentSnapshot) => boolean): Promise<SubagentSnapshot> {
  return harness.service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'subagent' && match(p.event.snapshot), 30_000)
    .then((p) => (p.event as { snapshot: SubagentSnapshot }).snapshot);
}

const childGot = (text: string, since: number) => requests.slice(since).some((r) => r.who === 'child' && r.users.at(-1) === text);

const assistantTexts = async (sessionId: string) => messagesOf((await harness.service.entries(sessionId)).entries).filter((m) => m.role === 'assistant').map((m) => messageText(m.content));
const subagentResult = async (sessionId: string) => messagesOf((await harness.service.entries(sessionId)).entries).filter((m) => m.role === 'toolResult').map((m) => messageText(m.content)).join('\n');

/** Waits for a tool result of the session that matches. */
const toolSaid = (sessionId: string, match: RegExp) => until(async () => match.test(await subagentResult(sessionId)), `a tool result matching ${match}`);

test('snapshot events round-trip; malformed ones and other notifies are told apart; the depth setting is clamped', () => {
  const snap: SubagentSnapshot = {
    id: 'sa-abc', parentId: null, toolCallId: 'c', depth: 1, description: 'd', background: true, status: 'running', partial: false,
    file: null, model: 'p/m', thinking: 'off', turns: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, activity: null, queued: [], startedAt: 1, runStartedAt: 1, endedAt: null, error: null,
  };
  assert.deepEqual(parseEvent(eventMessage('subagent', snap)), { channel: 'subagent', value: snap });
  assert.ok(isSnapshot(snap));
  assert.equal(parseEvent('hello'), null);
  assert.deepEqual(parseEvent('nc-ev:subagent:{bad'), { channel: 'subagent', value: undefined });
  assert.deepEqual(parseEvent('nc-ev:../x:{}'), { channel: '', value: undefined });
  for (const bad of [{ ...snap, id: '../x' }, { ...snap, status: 'weird' }, { ...snap, thinking: 'loud' }, { ...snap, usage: [] }, [snap]]) assert.equal(isSnapshot(bad), false);
  assert.deepEqual([undefined, '', 'x', '-1', '0', '3', '99'].map((v) => depthFromEnv(v)), [1, 1, 1, 1, 0, 3, 5]);
});

let bgSession = '';
let bgId = '';

test('a background subagent runs with the key, without subagent tools, and the parent passes on a new user message', async () => {
  const opened = await harness.service.create(project);
  bgSession = opened.sessionId;
  const running = snapshot(bgSession, (s) => s.status === 'running');
  await harness.service.prompt(bgSession, 'SA_BG go', []);
  const first = await running;
  bgId = first.id;
  assert.equal(first.depth, 1);
  assert.equal(first.parentId, null);
  assert.equal(first.description, 'probe');
  assert.equal(first.background, true);
  await until(() => server.held === 1, 'the subagent request');
  await until(() => harness.service.status(bgSession) === 'background', 'the session turn to end');

  const child = requests.find((r) => r.who === 'child')!;
  assert.equal(child.authorization, 'Bearer test-key', 'the key reaches the subagent from pi\'s memory');
  assert.ok(!child.tools.some((t) => t.startsWith('subagent')), `depth 1: no subagent tools, got ${child.tools.join(',')}`);
  const [early] = requests.filter((r) => r.who === 'session');
  assert.ok(early!.tools.includes(CODEMODE_TOOL) && !early!.tools.some((t) => t.startsWith('subagent')), `from scripts: ${early!.tools.join(',')}`);
  assert.ok(namespaces(early!.system)?.includes('subagents'), early!.system);
  assert.ok(!early!.system.includes('pass it with subagent_send'), 'the delegation rules come with the namespace\'s API');
  assert.match(child.system, /You are a subagent: another agent started you/);
  assert.ok(child.system.includes(OUTPUT_RULE), 'a subagent gets the output rule too');
  assert.ok(child.tools.includes(CODEMODE_TOOL), 'the caller\'s tools');
  assert.ok(!namespaces(child.system)?.includes('subagents'), 'depth 1: no subagents namespace');
  assert.ok(namespaces(child.system)?.includes('tasks'), child.system);
  assert.ok(!child.system.includes('subagent_send'), 'depth 1: no delegation rules for the subagent');

  // The user writes in the main chat; the model forwards it with subagent_send.
  await harness.service.prompt(bgSession, 'UPDATE: use port 8080', []);
  await until(() => requests.some((r) => r.who === 'session' && r.users.at(-1)?.startsWith('UPDATE') === true) && harness.service.status(bgSession) === 'background', 'the forward');
  assert.ok((await assistantTexts(bgSession)).some((t) => t.startsWith('tool said: ') && t.includes('Delivered to running subagent')));

  const done = snapshot(bgSession, (s) => s.id === bgId && s.status === 'idle');
  server.release();
  const finished = await done;
  assert.ok(finished.turns >= 2);
  assert.ok(finished.usage.input > 0);
  await until(() => requests.some((r) => r.who === 'session' && r.users.some((u) => u.includes('<subagent_result'))), 'the result message to wake the session');
  await until(() => harness.service.status(bgSession) === 'idle', 'the woken turn');
  const texts = await assistantTexts(bgSession);
  assert.ok(texts.some((t) => t.startsWith('GOT') && t.includes('child saw: CHILD_HOLD do the thing | UPDATE: use port 8080')), texts.join('\n'));
});

test('moving a queued message keeps the result of a subagent that waits in the same queue', async () => {
  const { sessionId } = await harness.service.create(project);
  const done = snapshot(sessionId, (s) => s.status === 'idle');
  await harness.service.prompt(sessionId, 'SA_QUICK go', []);
  await done;
  await until(() => server.held === 1, 'the rest of the turn');
  await harness.service.prompt(sessionId, 'mine', []);
  await harness.service.setQueueMode(sessionId, 'mine', 'followUp');
  await harness.service.setQueueMode(sessionId, 'mine', 'steer');
  server.release();
  await until(() => requests.some((r) => r.who === 'session' && r.users.includes('mine')) && harness.service.status(sessionId) === 'idle', 'the end of the turn');
  const { entries } = await harness.service.entries(sessionId);
  assert.equal(entries.filter((e) => e.type === 'custom_message' && e.customType === RESULT_MESSAGE).length, 1, 'delivered once');
  assert.ok((await assistantTexts(sessionId)).some((t) => t.startsWith('GOT')));
  assert.equal(messagesOf(entries).filter((m) => m.role === 'user' && messageText(m.content) === 'mine').length, 1);
});

test('subagent session files stay out of the session list and are readable for the card', async () => {
  const [listed] = await subagents.list(bgSession);
  assert.equal(listed?.id, bgId);
  assert.ok(samePath(path.dirname(listed?.file ?? ''), subagentsDir(harness.paths.sessionsDir, bgSession)), listed?.file ?? 'no file');
  const { entries, next } = await subagents.entries(listed!.file!, 0);
  assert.deepEqual((await subagents.entries(listed!.file!, next)).entries, [], 'reading on from the end gives nothing new');
  assert.ok(messagesOf(entries).some((m) => m.role === 'user' && messageText(m.content).startsWith('UPDATE')));
  await harness.index.refresh();
  // The subagent's id is its pi session id, which names its file.
  const childSessionId = /_(sa-[0-9a-f]+)\.jsonl$/.exec(listed!.file!)?.[1];
  assert.equal(childSessionId, bgId);
  assert.ok(harness.service.list().some((s) => s.id === bgSession));
  assert.ok(!harness.service.list().some((s) => s.id === childSessionId), 'the subagent session is not listed');
  assert.deepEqual(await readdir(subagentsDir(harness.paths.sessionsDir, bgSession)), [path.basename(listed!.file!)]);
  await assert.rejects(subagents.entries(path.join(tmp, 'elsewhere.jsonl'), 0), /not a subagent session file/);
});

test('the card continues a finished subagent, and a stopped one too', async () => {
  const resumed = snapshot(bgSession, (s) => s.id === bgId && s.status === 'idle');
  const running = await subagents.send(bgSession, bgId, 'CARD follow-up');
  assert.equal(running.status, 'running');
  assert.ok((await resumed).turns >= 3);
  await until(() => harness.service.status(bgSession) === 'idle', 'the woken turn');

  const opened = await harness.service.create(project);
  const started = snapshot(opened.sessionId, (x) => x.status === 'running');
  await harness.service.prompt(opened.sessionId, 'SA_STOPME go', []);
  const { id } = await started;
  await until(() => server.held === 1, 'the held subagent');
  assert.equal((await subagents.stop(opened.sessionId, id)).status, 'stopped');
  server.release();
  const continued = snapshot(opened.sessionId, (x) => x.id === id && x.status === 'idle');
  await subagents.send(opened.sessionId, id, 'CONTINUE after stop');
  await continued;
  await until(() => childGot('CONTINUE after stop', 0), 'the continued run');
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the woken turn');
});

test('background_stop stops a subagent the session started, which continues later; an unknown id lists what runs', async () => {
  const opened = await harness.service.create(project);
  const started = snapshot(opened.sessionId, (x) => x.status === 'running');
  const before = requests.length;
  await harness.service.prompt(opened.sessionId, 'SA_STOPTOOL go', []);
  const { id } = await started;
  await until(() => server.held === 1 && harness.service.status(opened.sessionId) === 'background', 'the held subagent');
  const child = requests.slice(before).find((r) => r.who === 'child')!;
  assert.ok(child.tools.includes('background_stop'), `with bash it can stop its commands: ${child.tools.join(',')}`);

  await harness.service.prompt(opened.sessionId, 'STOP sa-nothere', []);
  await toolSaid(opened.sessionId, /sa-nothere/);
  assert.match(await subagentResult(opened.sessionId), new RegExp(`No background command or subagent sa-nothere is running\\. Running: ${id} \\(stop by tool\\)\\.`));

  const stopped = snapshot(opened.sessionId, (x) => x.id === id && x.status === 'stopped');
  await harness.service.prompt(opened.sessionId, `STOP ${id}`, []);
  await stopped;
  server.release();
  await toolSaid(opened.sessionId, /Stopped subagent/);
  assert.match(await subagentResult(opened.sessionId), new RegExp(`Stopped subagent ${id}\\. It can be continued later with subagent_send\\.`));

  const continued = snapshot(opened.sessionId, (x) => x.id === id && x.status === 'idle');
  await subagents.send(opened.sessionId, id, 'CONTINUE after the tool stopped it');
  await continued;
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the woken turn');
});

test('a subagent continues from its file after its pi process is gone, from the card and from the model', async () => {
  await killPi(harness, bgSession);
  assert.deepEqual(await subagents.list(bgSession), [], 'nothing in memory without pi');

  // The card: starts pi again, which opens the subagent's file with its stored options.
  const before = requests.length;
  await subagents.send(bgSession, bgId, 'AFTER restart');
  await until(() => childGot('AFTER restart', before), 'the continued run');
  const child = requests.slice(before).find((r) => r.who === 'child')!;
  assert.ok(child.users.includes('CHILD_HOLD do the thing') && child.users.includes('UPDATE: use port 8080'), 'the whole history is back');
  assert.ok(!child.tools.some((t) => t.startsWith('subagent')), 'stored options: still no subagent tools');
  assert.match(child.system, /You are a subagent/);
  await until(() => harness.service.status(bgSession) === 'idle' && requests.slice(before).some((r) => r.who === 'session' && r.users.some((u) => u.includes('AFTER restart'))), 'the result in the session');

  // The model: finds the file through its own subagent tool result.
  await killPi(harness, bgSession);
  const before2 = requests.length;
  await harness.service.prompt(bgSession, 'UPDATE: from the model after restart', []);
  await until(() => childGot('UPDATE: from the model after restart', before2), 'the model-continued run');
  await until(() => harness.service.status(bgSession) === 'idle' && requests.slice(before2).some((r) => r.who === 'session' && r.users.some((u) => u.includes('<subagent_result') && u.includes('from the model after restart'))), 'its result in the session');
  await until(() => harness.service.status(bgSession) === 'idle', 'the woken turn');
});

/** What the model is told of subagents in requests since `from`: each result message once. */
const results = (from: number) => [...new Set(requests.slice(from).filter((r) => r.who === 'session').flatMap((r) => r.users.filter((u) => u.includes('<subagent_result'))))];

test('a reply the caller did not get before its pi ended reaches it once, with the next message', async () => {
  const { sessionId } = await harness.service.create(project);
  const done = snapshot(sessionId, (s) => s.status === 'idle');
  await harness.service.prompt(sessionId, 'SA_QUICK lost', []);
  const { id, file } = await done;
  await until(() => server.held === 1, 'the rest of the turn');
  await killPi(harness, sessionId);
  server.release();

  const before = requests.length;
  await harness.service.ensure(sessionId);
  const [listed] = await subagents.list(sessionId);
  assert.deepEqual({ id: listed?.id, status: listed?.status, file: listed?.file }, { id, status: 'idle', file }, 'it can be opened again');
  assert.equal(requests.length, before, 'a restart asks no model');
  await settledTurn(harness, sessionId, 'any news?');
  assert.match(results(before)[0]!, new RegExp(`id="${id}" status="idle">\\ngrand done`));
  await killPi(harness, sessionId);
  const again = requests.length;
  await settledTurn(harness, sessionId, 'and now?');
  assert.equal(requests.slice(again).at(-1)!.users.filter((u) => u.includes('<subagent_result')).length, 1, 'told once');
  await harness.service.delete([sessionId]);
});

test('a cut-off subagent whose file is gone cannot be continued; one the user stopped is not reported again', async () => {
  const { sessionId } = await harness.service.create(project);
  const started = snapshot(sessionId, (s) => s.status === 'running');
  await harness.service.prompt(sessionId, 'SA_BG cut', []);
  const { id, file } = await started;
  await until(() => server.held === 1 && harness.service.status(sessionId) === 'background', 'the held subagent');
  await killPi(harness, sessionId);
  server.release();
  await rm(file!);
  const before = requests.length;
  await settledTurn(harness, sessionId, 'any news?');
  assert.match(results(before)[0]!, new RegExp(`id="${id}" status="stopped">\\nIt no longer runs, .*cannot be continued`));

  const second = snapshot(sessionId, (s) => s.status === 'running');
  await harness.service.prompt(sessionId, 'SA_STOPME go', []);
  const stopme = await second;
  await until(() => server.held === 1 && harness.service.status(sessionId) === 'background', 'the held subagent');
  await subagents.stop(sessionId, stopme.id);
  server.release();
  await settledTurn(harness, sessionId, 'who stopped it?');
  assert.match(requests.at(-1)!.users.join('\n'), new RegExp(`id="${stopme.id}" status="stopped">\\nThe user stopped it before it finished\\.`));
  await killPi(harness, sessionId);
  await settledTurn(harness, sessionId, 'once more');
  assert.equal(requests.at(-1)!.users.filter((u) => u.includes('<subagent_result')).length, 2, 'each told once');
  await harness.service.delete([sessionId]);
});

test('after a restart a reply that the call itself returned is not told again, however long the brief', async () => {
  const { sessionId } = await harness.service.create(project);
  await settledTurn(harness, sessionId, 'SA_RO go');
  await settledTurn(harness, sessionId, 'SA_BRIEF go');
  await killPi(harness, sessionId);
  await settledTurn(harness, sessionId, 'any news?');
  const listed = await subagents.list(sessionId);
  assert.deepEqual(listed.map((s) => s.status), ['idle', 'idle']);
  await rm(listed[0]!.file!);
  await killPi(harness, sessionId);
  await settledTurn(harness, sessionId, 'and without the file?');
  assert.ok(!requests.at(-1)!.users.some((u) => u.includes('<subagent_result')), requests.at(-1)!.users.join('\n'));
  await harness.service.delete([sessionId]);
});

test('what a saved transcript tells of a subagent: whether its call waited, and what a run cut off at its turn limit left', () => {
  type Entries = Parameters<typeof savedRun>[0];
  const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const message = (s: number, m: object) => ({ type: 'message', id: `m${s}`, parentId: null, timestamp: at(s), message: m });
  const custom = (s: number, data: object) => ({ type: 'custom', customType: 'nc-background', id: `c${s}`, parentId: null, timestamp: at(s), data });
  // Killed before the first reply: nothing follows the prompt.
  const cut = savedRun([message(2, { role: 'user', content: 'go' })] as unknown as Entries, null);
  assert.equal(cut.status, 'stopped');
  // The arguments were too long for pi's record of the script's calls.
  const caller = (background: boolean) => [message(0, { role: 'assistant', content: [{ type: 'toolCall', id: 'x', name: CODEMODE_TOOL, arguments: { code: `await tools.subagent({ prompt, background: ${background} })` } }] }), custom(1, { id: 'sa-1', file: 'f' }), message(3, { role: 'toolResult', toolCallId: 'x', toolName: CODEMODE_TOOL, content: [], isError: false, nestedCalls: { complete: false, calls: [{ id: 'x/1', name: 'subagent', status: 'ok', durationMs: 40 }] } })] as unknown as Entries;
  assert.equal(untold(caller(true), 'sa-1', 'x/1', cut, true), true, 'it only got the id');
  assert.equal(untold(caller(false), 'sa-1', 'x/1', cut, true), false, 'it waited');
  assert.equal(untoldWithoutFile(caller(true), 'sa-1'), true);

  const limited = [
    message(1, { role: 'user', content: 'go' }), message(2, { role: 'assistant', content: [], stopReason: 'toolUse' }), custom(3, { id: 'bg-abcd', command: 'sleep 60' }),
    message(4, { role: 'toolResult', toolCallId: 'y', toolName: 'bash', isError: false, content: [{ type: 'text', text: `it ${GOES_ON} bg-abcd` }] }),
  ];
  assert.equal(savedRun(limited as unknown as Entries, 1).partial, true);
  const next = [...limited, message(5, { role: 'user', content: 'more' }), message(6, { role: 'assistant', content: [], stopReason: 'stop' })];
  assert.equal(savedRun(next as unknown as Entries, 1).status, 'idle', 'the next run did not wait for the command');
});

test('a running subagent blocks branching, and an Agent settings change waits for it before restarting pi', async () => {
  const proc = harness.service.processOf(bgSession)!;
  const running = snapshot(bgSession, (s) => s.status === 'running');
  await harness.service.prompt(bgSession, 'SA_BG again', []);
  const second = await running;
  await until(() => server.held === 1 && harness.service.status(bgSession) === 'background', 'the held subagent');
  // Replacing the session would end the subagent, so branching waits for it like for a turn.
  const userEntry = (await harness.service.entries(bgSession)).entries.find((e) => e.type === 'message' && (e.message as { role: string }).role === 'user')!;
  await assert.rejects(harness.service.fork(bgSession, userEntry.id), /subagents/);
  await harness.settings.updateAgent({ subagentDepth: 2 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(harness.service.processOf(bgSession), proc, 'not restarted while a subagent runs');
  server.release();
  await snapshot(bgSession, (s) => s.id === second.id && s.status === 'idle');
  await until(() => harness.service.processOf(bgSession) !== proc && harness.service.processOf(bgSession) !== undefined, 'the restart');
});

test('with depth 2 a subagent can start one, whose own has no subagent tools', async () => {
  const opened = await harness.service.create(project);
  const grand = snapshot(opened.sessionId, (s) => s.depth === 2 && s.status === 'idle');
  await harness.service.prompt(opened.sessionId, 'SA_NEST go', []);
  const g = await grand;
  assert.match(g.parentId ?? '', /^sa-/);
  const [child] = requests.filter((r) => r.who === 'child' && r.users[0] === 'CHILD_NEST');
  const grandReq = requests.find((r) => r.who === 'grand')!;
  assert.ok(child!.tools.includes(CODEMODE_TOOL) && !child!.tools.includes('subagent'), `depth 1 of 2 reaches them from scripts: ${child!.tools.join(',')}`);
  assert.ok(namespaces(child!.system)?.includes('subagents'), child!.system);
  assert.ok(!namespaces(grandReq.system)?.includes('subagents'), 'at the depth limit there are none');
  assert.ok(!grandReq.tools.some((t) => t.startsWith('subagent')), `depth 2 of 2 has none: ${grandReq.tools.join(',')}`);
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the turn');
  const texts = await assistantTexts(opened.sessionId);
  assert.ok(texts.some((t) => /child got: [\s\S]*<subagent_result[\s\S]*grand done/.test(t)), texts.join('\n'));
});

test('a finished subagent continues, tracked, when its own background subagent reports, and its reply reaches the session', async () => {
  const opened = await harness.service.create(project);
  const childIdle = snapshot(opened.sessionId, (x) => x.depth === 1 && x.status === 'idle');
  await harness.service.prompt(opened.sessionId, 'SA_NESTBG go', []);
  const child = await childIdle;
  await until(() => server.held === 1, 'the held grandchild');
  const resumed = snapshot(opened.sessionId, (x) => x.id === child.id && x.status === 'running');
  const childDone = snapshot(opened.sessionId, (x) => x.id === child.id && x.status === 'idle' && x.turns > child.turns);
  server.release();
  await resumed;
  await childDone;
  await until(() => harness.service.status(opened.sessionId) === 'idle' && requests.some((r) => r.who === 'session' && r.users.some((u) => u.includes('child final after grand'))), 'the child reply in the session');
  // Its session was freed after the first run: its tools come back from its file.
  const continued = requests.findLast((r) => r.who === 'child' && r.users[0] === 'CHILD_NESTBG' && r.users.some((u) => u.includes('<subagent_result')))!;
  assert.ok(continued.tools.includes(CODEMODE_TOOL), continued.tools.join(','));
  assert.ok(namespaces(continued.system)?.includes('subagents'), continued.system);

  await harness.service.close(opened.sessionId);
  await harness.service.ensure(opened.sessionId);
  assert.deepEqual((await subagents.list(opened.sessionId)).map((s) => s.status), ['idle', 'idle'], 'after a restart both are done still');
  const before = requests.length;
  await subagents.send(opened.sessionId, child.id, 'CONTINUE after the restart');
  await until(() => requests.slice(before).some((r) => r.who === 'child'), 'its next run');
  assert.equal(requests.slice(before).find((r) => r.who === 'child')!.users.filter((u) => u.includes('<subagent_result')).length, 1, 'the reply of its own one is not told again');
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the woken turn');
});

test('a subagent a script waited for when the app closed is reported as interrupted; not one that the user stopped with the script', async () => {
  for (const byUser of [false, true]) {
    const { sessionId } = await harness.service.create(project);
    const running = snapshot(sessionId, (s) => s.status === 'running');
    await harness.service.prompt(sessionId, 'SA_SYNC cut', []);
    const { id } = await running;
    await until(() => server.held === 1, 'the held subagent');
    if (byUser) {
      await harness.service.abort(sessionId);
      await until(() => harness.service.status(sessionId) === 'idle', 'the aborted turn');
    }
    await harness.service.close(sessionId);
    server.release();
    await settledTurn(harness, sessionId, 'any news?');
    assert.equal(requests.at(-1)!.users.join('\n').includes(`id="${id}" status="stopped">\nInterrupted`), !byUser);
    await harness.service.delete([sessionId]);
  }
});

test('a finished subagent whose own one was cut off counts as interrupted, and each hears of its own', async () => {
  const { sessionId } = await harness.service.create(project);
  const grand = snapshot(sessionId, (s) => s.depth === 2 && s.activity?.kind === 'running');
  const child = snapshot(sessionId, (s) => s.depth === 1 && s.status === 'idle');
  await harness.service.prompt(sessionId, 'SA_CUTNEST go', []);
  const [{ id: grandId }, { id: childId }] = await Promise.all([grand, child]);
  await until(() => requests.some((r) => r.who === 'session' && r.users.some((u) => u.includes('child waits'))) && !harness.service.processOf(sessionId)!.streaming, 'the first reply in the session');
  await harness.service.close(sessionId);

  const before = requests.length;
  await settledTurn(harness, sessionId, 'any news?');
  assert.deepEqual((await subagents.list(sessionId)).map((s) => [s.id, s.status]).toSorted(), [[childId, 'stopped'], [grandId, 'stopped']].toSorted());
  assert.match(results(before).at(-1)!, new RegExp(`id="${childId}" status="stopped">\\nInterrupted before it finished: .* subagent_send with this id continues it\\.`));
  assert.ok(!results(before).some((r) => r.includes(grandId)), 'not its caller');
  await killPi(harness, sessionId);
  const again = requests.length;
  await settledTurn(harness, sessionId, 'and now?');
  assert.equal(requests.at(-1)!.users.filter((u) => u.includes('Interrupted')).length, 1, 'told once');
  await subagents.send(sessionId, childId, 'CONTINUE nest');
  await until(() => requests.slice(again).some((r) => r.who === 'child' && r.users.some((u) => u.includes(grandId) && u.includes('Interrupted'))), 'the subagent to hear of its own');
  await until(() => harness.service.status(sessionId) === 'idle', 'the woken turn');
  await harness.service.delete([sessionId]);
});

test('a finished subagent hears on its next run that the user stopped its own one', async () => {
  const { sessionId } = await harness.service.create(project);
  const grand = snapshot(sessionId, (s) => s.depth === 2 && s.activity?.kind === 'running');
  const child = snapshot(sessionId, (s) => s.depth === 1 && s.status === 'idle');
  await harness.service.prompt(sessionId, 'SA_CUTNEST live', []);
  const [{ id: grandId }, { id: childId }] = await Promise.all([grand, child]);
  await subagents.stop(sessionId, grandId);
  const before = requests.length;
  await subagents.send(sessionId, childId, 'CONTINUE live');
  await until(() => requests.slice(before).some((r) => r.who === 'child'), 'its next run');
  assert.ok(requests.slice(before).find((r) => r.who === 'child')!.users.some((u) => u.includes(grandId) && u.includes('The user stopped it')));
  await until(() => harness.service.status(sessionId) === 'idle', 'the woken turn');
  await harness.service.delete([sessionId]);
});

test('stopping the session\'s turn stops a subagent it waits for', async () => {
  const opened = await harness.service.create(project);
  const running = snapshot(opened.sessionId, (s) => s.status === 'running' && !s.background);
  await harness.service.prompt(opened.sessionId, 'SA_SYNC go', []);
  const s = await running;
  await until(() => server.held === 1, 'the held subagent');
  const stopped = snapshot(opened.sessionId, (x) => x.id === s.id && x.status === 'stopped');
  await harness.service.abort(opened.sessionId);
  await stopped;
  server.release();
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the aborted turn');
});

test('a subagent loads project .pi/ skills only when the project is trusted', async () => {
  await mkdir(path.join(tmp, 'pi-project', '.pi', 'skills', 'proj-secret'), { recursive: true });
  // Trust decisions are keyed by the resolved path, as the app records them.
  const dir = await realpath(path.join(tmp, 'pi-project'));
  await writeFile(path.join(dir, '.pi', 'skills', 'proj-secret', 'SKILL.md'), '---\nname: proj-secret\ndescription: A project skill\n---\nDo things.\n');
  for (const trusted of [false, true]) {
    await harness.settings.setTrust(dir, trusted);
    const opened = await harness.service.create(dir);
      const done = snapshot(opened.sessionId, (x) => x.status === 'idle');
    const before = requests.length;
    await harness.service.prompt(opened.sessionId, 'SA_BG trust', []);
    await until(() => server.held === 1, 'the held subagent');
    server.release();
    await done;
    const child = requests.slice(before).find((r) => r.who === 'child')!;
    const session = requests.slice(before).find((r) => r.who === 'session')!;
    assert.equal(session.system.includes('proj-secret'), trusted, `session, trusted=${trusted}`);
    assert.equal(child.system.includes('proj-secret'), trusted, `subagent, trusted=${trusted}`);
    await until(() => harness.service.status(opened.sessionId) === 'idle', 'the woken turn');
  }
});

test('depth 0 removes the subagent tools', async () => {
  await harness.settings.updateAgent({ subagentDepth: 0 });
  const opened = await harness.service.create(project);
  const before = requests.length;
  await harness.service.prompt(opened.sessionId, 'plain', []);
  await until(() => requests.length > before && harness.service.status(opened.sessionId) === 'idle', 'the turn');
  assert.ok(!requests.at(-1)!.tools.some((t) => t.startsWith('subagent')), requests.at(-1)!.tools.join(','));
  const system = requests.at(-1)!.system;
  assert.ok(!/- subagent:|subagent_send/.test(system), 'no subagent tools or rules in the system prompt');
  // The card's calls still reach the extension: listing answers without a model request.
  const count = requests.length;
  assert.deepEqual(await subagents.list(opened.sessionId), []);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(requests.length, count, 'no model request from the list command');
});

test('deleting a session removes its subagents\' transcripts', async () => {
  await harness.settings.updateAgent({ subagentDepth: 1 });
  const opened = await harness.service.create(project);
  const done = snapshot(opened.sessionId, (x) => x.status === 'idle');
  await harness.service.prompt(opened.sessionId, 'SA_BG delete', []);
  await until(() => server.held === 1, 'the held subagent');
  server.release();
  await done;
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the woken turn');
  const dir = subagentsDir(harness.paths.sessionsDir, opened.sessionId);
  assert.equal((await readdir(dir)).length, 1);
  await harness.service.delete([opened.sessionId]);
  await assert.rejects(readdir(dir), /ENOENT/);
});

test('a clone continues the subagents of its origin, found through its copied tool result', async () => {
  const { entries } = await harness.service.entries(bgSession);
  const lastReply = entries.findLast((e) => e.type === 'message' && (e.message as { role: string }).role === 'assistant')!;
  const clone = await harness.service.fork(bgSession, lastReply.id);
  assert.equal(clone.mode, 'clone');
  const before = requests.length;
  assert.ok((await subagents.list(clone.sessionId)).some((s) => s.id === bgId), 'they can be opened from it');
  const told = (await harness.service.entries(clone.sessionId)).entries.filter((e) => e.type === 'custom_message' && e.customType === RESULT_MESSAGE).length;
  await harness.service.prompt(clone.sessionId, 'UPDATE: from the clone', []);
  await until(() => childGot('UPDATE: from the clone', before), 'the continued run');
  await until(() => harness.service.status(clone.sessionId) === 'idle' && requests.slice(before).some((r) => r.who === 'session' && r.users.some((u) => u.includes('<subagent_result') && u.includes('from the clone'))), 'its result in the clone');
  assert.equal((await harness.service.entries(clone.sessionId)).entries.filter((e) => e.type === 'custom_message' && e.customType === RESULT_MESSAGE).length, told + 1, 'nothing its origin was told is told again');
});

test('a subagent given a tools list has exactly those tools', async () => {
  const opened = await harness.service.create(project);
  const before = requests.length;
  await harness.service.prompt(opened.sessionId, 'SA_RO go', []);
  await until(() => harness.service.status(opened.sessionId) === 'idle' && requests.slice(before).some((r) => r.who === 'child'), 'the subagent');
  const child = requests.slice(before).find((r) => r.who === 'child')!;
  assert.deepEqual(child.tools.toSorted(), ['grep', 'read']);
  assert.equal(namespaces(child.system), null, 'without codemode no namespaces');
});

test('worktree: true runs a subagent in its own worktree from the caller\'s last commit; it goes with the session', async () => {
  const repo = await realpath(await makeRepo(path.join(tmp, 'wt-repo')));
  const session = (await harness.service.create(repo)).sessionId;
  const settled = harness.service.waitFor('pi.event', (p) => p.sessionId === session && p.event.type === 'agent_settled', 30_000);
  const before = requests.length;
  await harness.service.prompt(session, 'SA_WT go', []);
  await settled;

  const [tree] = (await new WorktreeStore(harness.paths.worktreesDir).all()).filter((ref) => ref.owner === session);
  assert.ok(tree, 'a worktree recorded for the session');
  assert.match(tree.branch, /^nullcode\/wt-edit-[0-9a-f]{6}$/);
  assert.equal(await readFile(path.join(tree.root, 'from-child.txt'), 'utf8'), 'child\n', 'the child wrote in its worktree');
  assert.equal(existsSync(path.join(repo, 'from-child.txt')), false, 'not in the caller\'s checkout');
  assert.equal(gitSync(tree.root, 'rev-parse', 'HEAD'), gitSync(repo, 'rev-parse', 'HEAD'), 'made from the caller\'s last commit');
  assert.ok(requests.slice(before).some((r) => r.who === 'child' && r.system.includes(`on the branch ${tree.branch}`)), 'the child is told');
  assert.ok((await subagentResult(session)).includes(`on the branch ${tree.branch}`), 'the caller learns the branch');
  assert.ok(harness.service.list().find((s) => s.id === session)?.worktree === null, 'the session itself stays in place');

  await harness.service.delete([session]);
  assert.equal(existsSync(tree.root), false, 'removed with its session');
  assert.equal(gitSync(repo, 'branch', '--list', tree.branch), '');
});

test('a subagent stopped while it starts, or whose model is unknown, does not run and leaves no worktree', async () => {
  const repo = await realpath(await makeRepo(path.join(tmp, 'wt-failed')));
  // Making a worktree takes a second, so the stop below comes while the subagent starts.
  await writeFile(path.join(repo, '.git', 'hooks', 'post-checkout'), '#!/bin/sh\nsleep 1\n', { mode: 0o755 });
  const session = (await harness.service.create(repo)).sessionId;
  const worktreesLeft = () => new WorktreeStore(harness.paths.worktreesDir).all().filter((ref) => ref.owner === session);
  const before = requests.length;
  const settled = () => harness.service.waitFor('pi.event', (p) => p.sessionId === session && p.event.type === 'agent_settled', 30_000);

  const failed = settled();
  await harness.service.prompt(session, 'SA_BADMODEL go', []);
  await failed;
  assert.match(await subagentResult(session), /unknown model nowhere\/none/);
  assert.deepEqual(worktreesLeft(), []);

  const starting = harness.service.waitFor('pi.event', (p) => p.sessionId === session && p.event.type === 'tool_execution_start' && p.event.toolName === 'subagent', 30_000);
  const stopped = settled();
  await harness.service.prompt(session, 'SA_WT go', []);
  await starting;
  // Its worktree exists: the start is under way.
  await until(() => worktreesLeft().length === 1, 'the worktree');
  await harness.service.abort(session);
  await stopped;
  await until(() => worktreesLeft().length === 0, 'the worktree to be removed');
  assert.ok(!requests.slice(before).some((r) => r.who === 'child'), 'no request of the subagent');
  assert.deepEqual(await subagents.list(session), []);
  await harness.service.delete([session]);
});

test('worktree: true outside a git repository fails the call with a hint', async () => {
  const session = (await harness.service.create(project)).sessionId;
  const settled = harness.service.waitFor('pi.event', (p) => p.sessionId === session && p.event.type === 'agent_settled', 30_000);
  await harness.service.prompt(session, 'SA_WT go', []);
  await settled;
  assert.match(await subagentResult(session), /needs a git repository/);
  await harness.service.delete([session]);
});
