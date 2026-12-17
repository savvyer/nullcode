/** What an agent does, as it reaches the app from a real pi: the session's events and a subagent's snapshots. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ActivityTracker, type Activity } from '../src/shared/activity.ts';
import { messageText, type PiEvent } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-progress-');
let server: FakeServer;
let harness: Harness;
let project = '';
/** Holds the answer to a compaction's request, which quotes the chat. */
let holdSummary = false;
/** `return_progress` of each request, by its first user message. */
const asked: Array<[string, boolean]> = [];

/** An answer of a llama.cpp server: it reports reading the prompt, thinks, then writes a command in two pieces. */
async function answer(req: ScriptRequest, out: ScriptReply): Promise<void> {
  const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
  const first = users[0] ?? '';
  asked.push([first, req.progress]);
  const build = { system_fingerprint: 'b12970-2d4f84836' };
  if (holdSummary && messageText(req.messages.at(-1)?.content).includes('TALK')) await out.hold();
  if (first.startsWith('SPAWN') && !req.messages.some((m) => m.role === 'tool')) return out.call('subagent', { prompt: 'COMMAND in a subagent', background: false });
  if (req.messages.at(-1)?.role === 'tool' || !first.startsWith('COMMAND')) return out.text(`${users.at(-1)} `.repeat(40));
  out.chunk({ role: 'assistant', content: null });
  await out.hold();
  out.chunk({ content: null }, { ...build, prompt_progress: { total: 9_000, cache: 0, processed: 2_048, time_ms: 5 } });
  await out.hold();
  out.chunk({ reasoning_content: 'hm' }, build);
  await out.hold();
  out.chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'bash', arguments: '{"command":"sleep 0.3; ' } }] }, build);
  await out.hold();
  out.chunk({ tool_calls: [{ index: 0, function: { arguments: 'echo hi"}' } }] }, build);
  out.finish('tool_calls');
}

before(async () => {
  server = await startFakeOpenAI(answer);
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url, { reasoning: true }), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'low' });
  project = path.join(tmp, 'project');
  await mkdir(project);
});

const brief = (a: Activity | null) => [a?.kind, a?.tool, a?.progress?.processed, a?.args?.['command']].filter((x) => x !== undefined).join(' ');

/** Lets the server go on piece by piece, so that each state lasts. */
async function steps(current: () => string, expected: readonly string[]): Promise<void> {
  for (const state of expected) {
    await until(() => server.held === 1 && current() === state, () => `"${state}"; it is "${current()}"`);
    server.release();
  }
}

test('a session: waiting, reading the prompt, thinking, writing a call, running it', async () => {
  const { sessionId } = await harness.service.create(project);
  const tracker = new ActivityTracker();
  const seen: string[] = [];
  let sized = false;
  const off = harness.service.on('pi.event', (p) => {
    if (p.sessionId !== sessionId) return;
    if (tracker.apply(p.event as PiEvent, Date.now())) seen.push(brief(tracker.value));
    sized ||= tracker.value?.progress !== undefined && tracker.value.progress.processed === undefined;
  });
  try {
    await harness.service.prompt(sessionId, 'COMMAND go', []);
    await steps(() => brief(tracker.value), ['prefill', 'prefill 2048', 'thinking', 'calling bash']);
    await until(() => harness.service.status(sessionId) === 'idle', 'the end of the turn');
    assert.ok(seen.includes('running bash sleep 0.3; echo hi'), seen.join(' | '));
    assert.equal(tracker.value, null);
    assert.ok(sized, 'the size is pi\'s own estimate, for any provider');
    const own = asked.filter(([first]) => first.startsWith('COMMAND go')).map(([, progress]) => progress);
    assert.deepEqual(own, [false, true], 'asked of the server once it proved to be llama.cpp');
  } finally {
    off();
  }
});

test('a subagent reports the same in its snapshots, with the command it writes', async () => {
  const { sessionId } = await harness.service.create(project);
  let now: Activity | null = null;
  const seen: string[] = [];
  const off = harness.service.on('pi.event', (p) => {
    if (p.sessionId !== sessionId || p.event.type !== 'subagent') return;
    now = p.event.snapshot.activity;
    seen.push(brief(now));
  });
  try {
    await harness.service.prompt(sessionId, 'SPAWN', []);
    await steps(() => brief(now), ['prefill', 'prefill 2048', 'thinking', 'calling bash sleep 0.3; ']);
    await until(() => harness.service.status(sessionId) === 'idle', 'the end of the turn');
    assert.ok(seen.includes('running bash sleep 0.3; echo hi'), seen.join(' | '));
    assert.equal(now, null, 'nothing after the run');
  } finally {
    off();
  }
});

test('a /compact works outside a turn: the session is in the background until it ends or is stopped', async () => {
  const { sessionId } = await harness.service.create(project);
  await harness.settings.updateAgent({ keepRecentTokens: 1 });
  for (const text of ['TALK one', 'TALK two', 'TALK three']) {
    await harness.service.prompt(sessionId, text, []);
    await until(() => asked.some(([first]) => first === 'TALK one') && harness.service.status(sessionId) === 'idle', text);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  holdSummary = true;
  const stopped = harness.service.compact(sessionId);
  const failed = assert.rejects(stopped, /cancelled/i);
  await until(() => server.held === 1, 'the request of the compaction');
  assert.equal(harness.service.status(sessionId), 'background');
  await harness.service.abort(sessionId);
  await failed;
  assert.equal(harness.service.status(sessionId), 'idle', 'stopped as a turn is');
  holdSummary = false;
  server.release();
  assert.ok(!(await harness.service.entries(sessionId)).entries.some((e) => e.type === 'compaction'));

  const statuses: string[] = [];
  const off = harness.service.on('session.status', (p) => { if (p.sessionId === sessionId) statuses.push(p.status); });
  try {
    await harness.service.compact(sessionId);
  } finally {
    off();
  }
  assert.equal(statuses[0], 'background');
  assert.equal(statuses.at(-1), 'idle');
  assert.ok((await harness.service.entries(sessionId)).entries.some((e) => e.type === 'compaction'), 'the record stays in the session');
});
