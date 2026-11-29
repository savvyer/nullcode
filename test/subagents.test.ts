/**
 * Subagents through the real pi, nullcode's host and session service, against a scripted local
 * OpenAI server: background run and result message, the parent passing a new user message to a
 * running subagent, the card's stop and write calls, a pending restart that waits for running
 * subagents, nesting up to the depth setting, depth 0, and where subagent session files go.
 *
 * The server tells the agents apart by the first user message of a request: `SA_*` is the session,
 * `CHILD*` a subagent, `GRAND` a subagent's subagent.
 */
import assert from 'node:assert/strict';
import { mkdir, readdir, realpath, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { text as readBody } from 'node:stream/consumers';
import { after, before, test } from 'node:test';
import { SubagentService } from '../src/main/subagents.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { depthFromEnv, eventMessage, parseEvent, type SubagentSnapshot } from '../src/shared/subagents.ts';
import { fakeModelsJson } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';

interface Req { who: 'session' | 'child' | 'grand'; tools: string[]; users: string[]; system: string; authorization: string | undefined }
interface ChatMessage { role: string; content?: unknown }

const tmp = await tempDir('nullcode-subagents-');
const requests: Req[] = [];
let holds: Array<() => void> = [];
let server: Server;
let url = '';
let harness: Harness;
let subagents: SubagentService;
let project = '';

const release = () => {
  for (const go of holds) go();
  holds = [];
};

/** The scripted model. */
async function answer(body: { model: string; messages: ChatMessage[]; tools?: Array<{ function: { name: string } }> }, res: import('node:http').ServerResponse, authorization: string | undefined): Promise<void> {
  const tools = (body.tools ?? []).map((t) => t.function.name);
  const users = body.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
  const first = users[0] ?? '';
  const who: Req['who'] = first.startsWith('GRAND') ? 'grand' : first.startsWith('CHILD') ? 'child' : 'session';
  const system = body.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => messageText(m.content)).join('\n');
  requests.push({ who, tools, users, system, authorization });
  const last = body.messages.at(-1);
  const lastText = messageText(last?.content);
  const toolTexts = body.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content));
  const chunk = (delta: Record<string, unknown>, finish: string | null = null) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const call = (name: string, args: unknown) => {
    res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, id: `call_${name}_${requests.length}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
    res.write(chunk({}, 'tool_calls'));
  };
  const reply = (text: string) => {
    res.write(chunk({ role: 'assistant', content: text }));
    res.write(chunk({}, 'stop'));
  };
  if (who === 'session') {
    const started = toolTexts.map((t) => /Started subagent (sa-[a-z0-9]+)/.exec(t)?.[1]).find(Boolean);
    if (last?.role === 'user' && lastText.startsWith('SA_BG')) call('subagent', { prompt: 'CHILD_HOLD do the thing', description: 'probe' });
    else if (last?.role === 'user' && lastText.startsWith('SA_NEST')) call('subagent', { prompt: 'CHILD_NEST', description: 'nest', background: false });
    else if (last?.role === 'user' && lastText.startsWith('SA_SYNC')) call('subagent', { prompt: 'CHILD_HOLD sync', background: false });
    else if (last?.role === 'user' && lastText.startsWith('UPDATE')) call('subagent_send', { id: started, message: lastText });
    else if (lastText.includes('<subagent_result')) reply(`GOT ${lastText}`);
    else reply(last?.role === 'tool' ? `tool said: ${lastText}` : 'session idle');
  } else if (who === 'child' && first.startsWith('CHILD_HOLD')) {
    if (toolTexts.length === 0) {
      await new Promise<void>((resolve) => holds.push(resolve));
      call('bash', { command: 'echo hi' });
    } else reply(`child saw: ${users.join(' | ')}`);
  } else if (who === 'child' && first.startsWith('CHILD_NEST')) {
    if (toolTexts.length === 0) call('subagent', { prompt: 'GRAND task', background: false });
    else reply(`child got: ${toolTexts[0]}`);
  } else reply('grand done');
  res.write(`data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 0, model: body.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } })}\n\n`);
  res.end('data: [DONE]\n\n');
}

before(async () => {
  server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) return void res.writeHead(404).end();
    await answer(JSON.parse(await readBody(req)), res, req.headers.authorization);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  subagents = new SubagentService(harness.paths.subagentsDir, (id) => harness.service.processOf(id));
  project = path.join(tmp, 'project');
  await mkdir(project);
});

after(async () => {
  release();
  await harness?.close();
  server?.closeAllConnections();
  server?.close();
});

/** Next snapshot of a session that matches. */
function snapshot(sessionId: string, match: (s: SubagentSnapshot) => boolean): Promise<SubagentSnapshot> {
  return harness.service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'subagent' && match(p.event.snapshot), 30_000)
    .then((p) => (p.event as { snapshot: SubagentSnapshot }).snapshot);
}

/** Waits until a condition holds (polling; for server-side state). */
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), `timed out waiting for ${what}`);
}

type Msg = { role: string; content: unknown };
const messagesOf = (entries: Array<{ type: string; message?: unknown }>): Msg[] => entries.flatMap((e) => (e.type === 'message' ? [e.message as Msg] : []));
const assistantTexts = async (sessionId: string) => messagesOf((await harness.service.entries(sessionId)).entries).filter((m) => m.role === 'assistant').map((m) => messageText(m.content));

test('snapshot notifies round-trip; malformed ones and other notifies are told apart; the depth setting is clamped', () => {
  const snap: SubagentSnapshot = {
    v: 1, id: 'sa-abc', parentId: null, rootSessionId: 's', toolCallId: 'c', depth: 1, description: 'd', background: true, status: 'running', partial: false,
    file: null, model: 'p/m', thinking: 'off', turns: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }, activity: null, startedAt: 1, endedAt: null, error: null,
  };
  assert.deepEqual(parseEvent(eventMessage(snap)), snap);
  assert.equal(parseEvent('hello'), null);
  assert.equal(parseEvent('nc-ev:subagent:{"v":1}'), 'invalid');
  assert.equal(parseEvent(eventMessage({ ...snap, id: '../x' })), 'invalid');
  assert.equal(parseEvent(eventMessage({ ...snap, status: 'weird' as never })), 'invalid');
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
  await until(() => holds.length === 1, 'the subagent request');
  await until(() => harness.service.status(bgSession) === 'idle', 'the session turn to end');

  const child = requests.find((r) => r.who === 'child')!;
  assert.equal(child.authorization, 'Bearer test-key', 'the key reaches the subagent from pi\'s memory');
  assert.ok(!child.tools.some((t) => t.startsWith('subagent')), `depth 1: no subagent tools, got ${child.tools.join(',')}`);
  const session = requests.find((r) => r.who === 'session')!;
  assert.ok(session.tools.includes('subagent'));
  // The system prompt lists the tools and adds the delegation rules; the subagent gets its own preamble.
  assert.match(session.system, /- subagent: Delegate a self-contained task/);
  assert.match(session.system, /- subagent_send: Pass new information/);
  assert.match(session.system, /pass it with subagent_send instead of starting a new subagent/);
  assert.match(child.system, /You are a subagent: another agent started you/);
  assert.ok(!child.system.includes('subagent_send'), 'depth 1: no delegation rules for the subagent');

  // The user writes in the main chat; the model forwards it with subagent_send.
  await harness.service.prompt(bgSession, 'UPDATE: use port 8080', []);
  await until(() => requests.some((r) => r.who === 'session' && r.users.at(-1)?.startsWith('UPDATE') === true) && harness.service.status(bgSession) === 'idle', 'the forward');
  assert.ok((await assistantTexts(bgSession)).some((t) => t.startsWith('tool said: Delivered to running subagent')));

  const done = snapshot(bgSession, (s) => s.id === bgId && s.status === 'idle');
  release();
  const finished = await done;
  assert.ok(finished.turns >= 2);
  assert.ok(finished.usage.input > 0);
  await until(() => requests.some((r) => r.who === 'session' && r.users.some((u) => u.includes('<subagent_result'))), 'the result message to wake the session');
  await until(() => harness.service.status(bgSession) === 'idle', 'the woken turn');
  const texts = await assistantTexts(bgSession);
  assert.ok(texts.some((t) => t.startsWith('GOT') && t.includes('child saw: CHILD_HOLD do the thing | UPDATE: use port 8080')), texts.join('\n'));
});

test('subagent session files stay out of the session list and are readable for the card', async () => {
  const [listed] = await subagents.list(bgSession);
  assert.equal(listed?.id, bgId);
  assert.ok(listed?.file?.startsWith(path.join(harness.paths.subagentsDir, bgSession)), listed?.file ?? 'no file');
  const entries = await subagents.entries(listed!.file!);
  assert.ok(messagesOf(entries).some((m) => m.role === 'user' && messageText(m.content).startsWith('UPDATE')));
  await harness.index.refresh();
  const childSessionId = /_([0-9a-f-]{36})\.jsonl$/.exec(listed!.file!)?.[1];
  assert.ok(childSessionId);
  assert.ok(harness.service.list().some((s) => s.id === bgSession));
  assert.ok(!harness.service.list().some((s) => s.id === childSessionId), 'the subagent session is not listed');
  assert.deepEqual(await readdir(path.join(harness.paths.subagentsDir, bgSession)), [path.basename(listed!.file!)]);
  await assert.rejects(subagents.entries(path.join(tmp, 'elsewhere.jsonl')), /not a subagent session file/);
});

test('the card can continue a finished subagent, and a stopped one cannot be continued', async () => {
  const resumed = snapshot(bgSession, (s) => s.id === bgId && s.status === 'idle');
  const running = await subagents.send(bgSession, bgId, 'CARD follow-up');
  assert.equal(running.status, 'running');
  assert.ok((await resumed).turns >= 3);
  await until(() => harness.service.status(bgSession) === 'idle', 'the woken turn');
  const stopped = await subagents.stop(bgSession, bgId);
  assert.equal(stopped.status, 'stopped');
  await assert.rejects(subagents.send(bgSession, bgId, 'again'), /stopped/);
});

test('an Agent settings change waits for running subagents before restarting pi', async () => {
  const proc = harness.service.processOf(bgSession)!;
  const running = snapshot(bgSession, (s) => s.status === 'running');
  holds = [];
  await harness.service.prompt(bgSession, 'SA_BG again', []);
  const second = await running;
  await until(() => holds.length === 1 && harness.service.status(bgSession) === 'idle', 'the held subagent');
  await harness.settings.updateAgent({ subagentDepth: 2 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(harness.service.processOf(bgSession), proc, 'not restarted while a subagent runs');
  release();
  await snapshot(bgSession, (s) => s.id === second.id && s.status === 'idle');
  await until(() => harness.service.processOf(bgSession) !== proc && harness.service.processOf(bgSession) !== undefined, 'the restart');
});

test('with depth 2 a subagent can start one, whose own has no subagent tools', async () => {
  const opened = await harness.service.create(project);
  const grand = snapshot(opened.sessionId, (s) => s.depth === 2 && s.status === 'idle');
  await harness.service.prompt(opened.sessionId, 'SA_NEST go', []);
  const g = await grand;
  assert.match(g.parentId ?? '', /^sa-/);
  const child = requests.find((r) => r.who === 'child' && r.users[0] === 'CHILD_NEST')!;
  const grandReq = requests.find((r) => r.who === 'grand')!;
  assert.ok(child.tools.includes('subagent'), `depth 1 of 2 has the tool: ${child.tools.join(',')}`);
  assert.ok(!grandReq.tools.some((t) => t.startsWith('subagent')), `depth 2 of 2 has none: ${grandReq.tools.join(',')}`);
  await until(() => harness.service.status(opened.sessionId) === 'idle', 'the turn');
  const texts = await assistantTexts(opened.sessionId);
  assert.ok(texts.some((t) => t.includes('child got: <subagent_result') && t.includes('grand done')), texts.join('\n'));
});

test('stopping the session\'s turn stops a subagent it waits for', async () => {
  const opened = await harness.service.create(project);
  holds = [];
  const running = snapshot(opened.sessionId, (s) => s.status === 'running' && !s.background);
  await harness.service.prompt(opened.sessionId, 'SA_SYNC go', []);
  const s = await running;
  await until(() => holds.length === 1, 'the held subagent');
  const stopped = snapshot(opened.sessionId, (x) => x.id === s.id && x.status === 'stopped');
  await harness.service.abort(opened.sessionId);
  await stopped;
  release();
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
    holds = [];
    const done = snapshot(opened.sessionId, (x) => x.status === 'idle');
    const before = requests.length;
    await harness.service.prompt(opened.sessionId, 'SA_BG trust', []);
    await until(() => holds.length === 1, 'the held subagent');
    release();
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
});
