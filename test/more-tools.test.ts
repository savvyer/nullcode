/** Every request is read as the fake server received it; `SEARCH <query>` makes the model call `tool_search`, `SPAWN` start a subagent. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { messageText } from '../src/shared/pi-types.ts';
import { OUTPUT_RULE } from '../src/shared/more-tools.ts';
import { SUBAGENT_TOOLS } from '../src/shared/subagents.ts';
import { fakeModelsJson, moreTools, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { killPi, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

interface Req { first: string; tools: string[]; system: string; results: string[]; declarations: string }

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-more-tools-');
const requests: Req[] = [];
let server: FakeServer;
let harness: Harness;
let project = '';

const SUBAGENTS = [...SUBAGENT_TOOLS];

before(async () => {
  server = await startFakeOpenAI((req, out) => {
    const last = req.messages.at(-1);
    const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
    requests.push({
      first: users[0] ?? '',
      tools: req.tools,
      system: req.system,
      results: req.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content)),
      declarations: JSON.stringify(req.declarations),
    });
    const text = messageText(last?.content);
    if (last?.role === 'user' && text.startsWith('SEARCH ')) out.call('tool_search', { query: text.slice(7) });
    else if (last?.role === 'user' && text === 'FIND') out.call('codemode', { code: 'return await api({ query: "subagents" })' });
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

const section = (req: Req) => moreTools(req.system);

const declares = (req: Req, names: string[]) => names.every((name) => req.tools.includes(name));
const declaresNone = (req: Req, names: string[]) => !names.some((name) => req.tools.includes(name));

let loaded = '';

test('the first request declares no subagent tool: it has tool_search, the section and the output rule', async () => {
  loaded = (await harness.service.create(project)).sessionId;
  const [first] = await turn(loaded, 'hi');
  assert.ok(declaresNone(first!, [...SUBAGENTS, 'codemode']), first!.tools.join(','));
  assert.ok(first!.tools.includes('tool_search'), first!.tools.join(','));
  assert.deepEqual(section(first!), ['subagents']);
  assert.match(first!.system, /Tools that are not declared yet\. To use one, call tool_search with its name first\.\n- subagents: delegate a self-contained task/);
  assert.ok(first!.system.includes(`- ${OUTPUT_RULE}`));
  assert.ok(!first!.system.includes('subagent_send'), 'no rules of tools that are not declared');
  assert.ok(!first!.declarations.includes('Codemode:'), 'an inactive codemode adds nothing to other tools\' descriptions');
});

test('tool_search declares the group in the next request with its rules; the section stays as it was', async () => {
  const [call, next] = await turn(loaded, 'SEARCH subagents');
  assert.ok(declaresNone(call!, SUBAGENTS));
  assert.match(next!.results[0]!, /^Loaded 3 tools\.[\s\S]*Rules for them:\n- [\s\S]*pass it with subagent_send instead of starting a new subagent/, 'the rules arrive with the tools');
  assert.ok(declares(next!, SUBAGENTS), next!.tools.join(','));
  // pi keeps a run's sections as its first request had them.
  assert.equal(next!.system, call!.system);

  const [later] = await turn(loaded, 'again');
  assert.ok(declares(later!, SUBAGENTS));
  assert.match(later!.system, /<rules>\n[\s\S]*pass it with subagent_send[\s\S]*<\/rules>/, 'from the next user message the rules are in the prompt');
  assert.equal(later!.declarations, next!.declarations);
  // The prefix of every later request: the declarations change with the search, the rules once after it.
  const [last] = await turn(loaded, 'once more');
  assert.deepEqual([last!.system, last!.declarations], [later!.system, later!.declarations]);
  assert.deepEqual(section(later!), ['subagents']);
});

const lastOf = async (sessionId: string, role: string) => (await harness.service.entries(sessionId)).entries.findLast((e) => e.type === 'message' && (e.message as { role: string }).role === role)!;

test('a found group stays declared in a resumed session, a clone and a fork past the call; a fork before it has none', async () => {
  const [before] = await turn(loaded, 'before a restart');
  await killPi(harness, loaded);
  const [resumed] = await turn(loaded, 'after a restart');
  assert.equal(resumed!.system, before!.system);
  assert.equal(resumed!.declarations, before!.declarations);
  assert.ok(declares(resumed!, SUBAGENTS), resumed!.tools.join(','));

  const clone = await harness.service.fork(loaded, (await lastOf(loaded, 'assistant')).id);
  assert.equal(clone.mode, 'clone');
  const [cloned] = await turn(clone.sessionId, 'in the clone');
  assert.ok(declares(cloned!, SUBAGENTS), cloned!.tools.join(','));
  assert.deepEqual(section(cloned!), ['subagents']);

  // The last user message comes after the call, so the fork's branch still holds it.
  const fork = await harness.service.fork(loaded, (await lastOf(loaded, 'user')).id);
  assert.equal(fork.mode, 'fork');
  const [forked] = await turn(fork.sessionId, 'in the fork');
  assert.ok(declares(forked!, SUBAGENTS), forked!.tools.join(','));

  const { entries } = await harness.service.entries(loaded);
  const firstUser = entries.find((e) => e.type === 'message' && (e.message as { role: string }).role === 'user')!;
  const early = await harness.service.fork(loaded, firstUser.id);
  const [fresh] = await turn(early.sessionId, 'before the call');
  assert.ok(declaresNone(fresh!, SUBAGENTS), fresh!.tools.join(','));
  assert.deepEqual(section(fresh!), ['subagents']);
});

test('a setting that removes the group keeps the section; the search then finds nothing', async () => {
  const { sessionId } = await harness.service.create(project);
  await turn(sessionId, 'hi');
  await harness.settings.updateAgent({ subagentDepth: 0 });
  await until(() => harness.service.status(sessionId) === 'idle', 'the restart');
  const [, off] = await turn(sessionId, 'SEARCH subagents');
  assert.ok(declaresNone(off!, SUBAGENTS));
  assert.deepEqual(section(off!), ['subagents']);
  assert.match(off!.results.at(-1)!, /No matching tools found/);
  await harness.settings.updateAgent({ subagentDepth: 1 });
});

test('codemode off and subagent depth 0 leave nothing to search for; the rule stays', async () => {
  await harness.settings.updateAgent({ codemode: 'off', subagentDepth: 0 });
  const { sessionId } = await harness.service.create(project);
  const [first] = await turn(sessionId, 'hi');
  assert.ok(declaresNone(first!, [...SUBAGENTS, 'codemode', 'tool_search']), first!.tools.join(','));
  assert.equal(section(first!), null);
  assert.ok(first!.system.includes(OUTPUT_RULE));
});

test('codemode only declares codemode alone; its scripts find the subagent tools', async () => {
  await harness.settings.updateAgent({ codemode: 'only', subagentDepth: 1 });
  const { sessionId } = await harness.service.create(project);
  const [first] = await turn(sessionId, 'hi');
  const [, answered] = await turn(sessionId, 'FIND');
  await harness.settings.updateAgent({ codemode: 'on' });
  assert.deepEqual(first!.tools, ['codemode']);
  assert.deepEqual(section(first!), ['subagents']);
  assert.match(first!.system, /To use one, find it with api\(\) in a codemode script\./);
  assert.match(first!.declarations, /api\(/);
  assert.match(answered!.results.join('\n'), /subagent_send/);
});

test('a session that found the subagent tools declares only codemode once codemode only is set', async () => {
  const { sessionId } = await harness.service.create(project);
  await turn(sessionId, 'SEARCH subagents');
  await harness.settings.updateAgent({ codemode: 'only' });
  await until(() => harness.service.status(sessionId) === 'idle', 'the restart');
  const [first] = await turn(sessionId, 'in codemode only');
  await harness.settings.updateAgent({ codemode: 'on' });
  assert.deepEqual(first!.tools, ['codemode']);
  assert.deepEqual(section(first!), ['subagents']);
});

test('a session without a folder gets tool_search, the section and the output rule like a project', async () => {
  const { sessionId } = await harness.service.createNoFolder();
  const [first] = await turn(sessionId, 'hi');
  for (const tool of ['tool_search', 'bash']) assert.ok(first!.tools.includes(tool), first!.tools.join(','));
  assert.notEqual(section(first!), null);
  assert.ok(first!.system.includes(OUTPUT_RULE));
});
