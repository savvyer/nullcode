/**
 * Every request is read as the fake server received it. `API <namespace>` makes the model read a
 * namespace with a codemode script, `SPAWN` start a subagent from one (src/shared/tool-namespaces.ts).
 */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { messageText } from '../src/shared/pi-types.ts';
import { CODEMODE_TOOL, NAMESPACE_RULE, OUTPUT_RULE } from '../src/shared/tool-namespaces.ts';
import { fakeModelsJson, namespaces, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { killPi, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

interface Req { tools: string[]; system: string; dates: string[]; results: string[]; declarations: string }

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-namespaces-');
const requests: Req[] = [];
let server: FakeServer;
let harness: Harness;
let project = '';

const CORE = ['read', 'bash', 'background_stop', 'edit', 'write', CODEMODE_TOOL];

before(async () => {
  server = await startFakeOpenAI((req, out) => {
    const last = req.messages.at(-1);
    requests.push({
      tools: req.tools,
      system: req.system,
      dates: req.dates,
      results: req.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content)),
      declarations: JSON.stringify(req.declarations),
    });
    const text = messageText(last?.content);
    if (last?.role === 'user' && text.startsWith('API ')) out.call(CODEMODE_TOOL, { code: `return await api(${JSON.stringify(text.slice(4))})` });
    else if (last?.role === 'user' && text === 'SPAWN') out.call('subagent', { prompt: 'CHILD look', background: false });
    else out.text('ok');
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = path.join(tmp, 'project');
  await mkdir(project);
});

/** The requests of one turn. */
async function turn(sessionId: string, text: string): Promise<Req[]> {
  const from = requests.length;
  await harness.service.prompt(sessionId, text, []);
  await until(() => requests.length > from && harness.service.status(sessionId) === 'idle', `the turn "${text}"`);
  return requests.slice(from);
}

const dateNotes = (req: Req) => req.dates.length;

let sessionId = '';

test('the first request declares pi\'s four tools, background_stop and codemode; the other tools are namespaces of its section', async () => {
  sessionId = (await harness.service.create(project)).sessionId;
  const [first] = await turn(sessionId, 'hi');
  assert.deepEqual([...first!.tools].sort(), [...CORE].sort());
  for (const name of ['subagents', 'tasks']) assert.ok(namespaces(first!.system)?.includes(name), first!.system);
  assert.ok(first!.system.includes(`- ${OUTPUT_RULE}`));
  assert.ok(first!.system.includes(`- ${NAMESPACE_RULE}`));
  assert.ok(!first!.system.includes('pass it with subagent_send'), 'no rules of tools that are not declared');
  assert.ok(!/<env>[\s\S]*Date:/.test(first!.system), 'the date is not in the prompt');
  assert.equal(dateNotes(first!), 1, 'the date comes as a message');
});

test('a namespace\'s API and rules come as a tool result; the prompt and the declarations stay', async () => {
  const [call, next] = await turn(sessionId, 'API subagents');
  assert.match(next!.results.at(-1)!, /subagent_send/);
  assert.match(next!.results.at(-1)!, /pass it with subagent_send instead of starting a new subagent/, 'the rules arrive with the API');
  assert.deepEqual([next!.system, next!.declarations], [call!.system, call!.declarations]);
  const [later] = await turn(sessionId, 'again');
  assert.deepEqual([later!.system, later!.declarations], [call!.system, call!.declarations]);
  assert.equal(dateNotes(later!), 1, 'told once a day');
});

test('a script calls a namespace\'s tool, and the prefix still stays', async () => {
  const [call, ...rest] = await turn(sessionId, 'SPAWN');
  const back = rest.find((r) => r.results.length > call!.results.length)!;
  assert.match(back.results.at(-1)!, /ok/);
  assert.deepEqual([back.system, back.declarations], [call!.system, call!.declarations]);
});

test('a resumed session sends the same prefix', async () => {
  const [before] = await turn(sessionId, 'before a restart');
  await killPi(harness, sessionId);
  const [resumed] = await turn(sessionId, 'after a restart');
  assert.deepEqual([resumed!.system, resumed!.declarations], [before!.system, before!.declarations]);
  assert.equal(dateNotes(resumed!), 1);
});

test('subagent depth 0 leaves the subagents namespace out', async () => {
  await harness.settings.updateAgent({ subagentDepth: 0 });
  const { sessionId: id } = await harness.service.create(project);
  const [first] = await turn(id, 'hi');
  await harness.settings.updateAgent({ subagentDepth: 1 });
  assert.deepEqual([...first!.tools].sort(), [...CORE].sort());
  assert.ok(!namespaces(first!.system)?.includes('subagents'), first!.system);
});

test('a session without a folder gets the same tools, section and rules as a project', async () => {
  const { sessionId: id } = await harness.service.createNoFolder();
  const [first] = await turn(id, 'hi');
  assert.deepEqual([...first!.tools].sort(), [...CORE].sort());
  assert.ok(namespaces(first!.system)?.includes('tasks'));
  assert.ok(first!.system.includes(OUTPUT_RULE));
});
