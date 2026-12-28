/** What the model is told about a call that keeps failing (repeats.ts), against the real pi. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { REPEATS, SAME_RESULTS } from '../pi-package/extensions/repeats.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-repeats-');
const NOTE = /You made the same (\w+) call (\d+) times in a row/;
let requests: ScriptRequest[] = [];
let server: FakeServer;
let harness: Harness;
let project = '';

const textsOf = (request: ScriptRequest, role: string) => request.messages.filter((m) => m.role === role).map((m) => messageText(m.content));
const notes = () => textsOf(requests.at(-1)!, 'user').filter((text) => NOTE.test(text));

/** Calls by the first user message: the next one for every result so far, then a reply. */
const CALLS: Record<string, Array<[string, Record<string, unknown>]>> = {
  FAILING: Array.from({ length: REPEATS + 1 }, () => ['bash', { command: 'exit 3' }]),
  INVALID: Array.from({ length: REPEATS }, () => ['edit', { edits: [] }]),
  WORKING: Array.from({ length: REPEATS + 1 }, () => ['bash', { command: 'true' }]),
  LOOPING: Array.from({ length: SAME_RESULTS + 1 }, () => ['codemode', { code: 'return (await tools.bash({ command: "cat missing.txt" })).exit_code' }]),
  CHANGING: Array.from({ length: SAME_RESULTS + 1 }, () => ['bash', { command: 'echo x >> grows.txt; cat grows.txt' }]),
  MIXED: [['bash', { command: 'exit 3' }], ['bash', { command: 'exit 3' }], ['bash', { command: 'true' }], ['bash', { command: 'exit 3' }]],
};

async function answer(req: ScriptRequest, out: ScriptReply): Promise<void> {
  requests.push(req);
  const next = CALLS[textsOf(req, 'user')[0]!]?.[textsOf(req, 'tool').length];
  if (next) out.call(...next);
  else out.text('done');
}

before(async () => {
  server = await startFakeOpenAI(answer);
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = path.join(tmp, 'project');
  await mkdir(project);
});

async function run(text: string): Promise<void> {
  requests = [];
  const { sessionId } = await harness.service.create(project);
  const settled = harness.service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'agent_settled', 30_000);
  await harness.service.prompt(sessionId, text, []);
  await settled;
  await harness.service.close(sessionId);
}

test(`the same call failing ${REPEATS} times in a row brings one note, also when pi rejects its arguments`, async () => {
  await run('FAILING');
  assert.deepEqual(notes().map((text) => NOTE.exec(text)!.slice(1)), [['bash', String(REPEATS)]]);
  await run('INVALID');
  assert.deepEqual(notes().map((text) => NOTE.exec(text)!.slice(1)), [['edit', String(REPEATS)]]);
});

test(`the same call with the same result ${SAME_RESULTS} times in a row brings one note, a script's too`, async () => {
  await run('LOOPING');
  assert.equal(notes().length, 1);
  assert.match(notes()[0]!, new RegExp(`same codemode call ${SAME_RESULTS} times in a row and got the same result`));
  await run('CHANGING');
  assert.deepEqual(notes(), [], 'its result changes');
});

test('calls that work, and failures with one between them, bring no note', async () => {
  await run('WORKING');
  assert.deepEqual(notes(), []);
  await run('MIXED');
  assert.deepEqual(notes(), []);
});
