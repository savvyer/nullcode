/** Every request is read as the fake server received it; `LOAD <group>` makes the model call `load_tool`, `TWICE <group>` twice in one turn, `SPAWN` start a subagent. */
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

interface Req { first: string; tools: string[]; system: string; results: string[]; declarations: string; loadable: string[] | null }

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
    const loader = req.declarations.find((d) => d.function.name === 'load_tool') as { function: { parameters?: { properties?: { name?: { enum?: string[] } } } } } | undefined;
    const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
    requests.push({
      first: users[0] ?? '',
      tools: req.tools,
      system: req.system,
      results: req.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content)),
      declarations: JSON.stringify(req.declarations),
      loadable: loader ? (loader.function.parameters?.properties?.name?.enum ?? []) : null,
    });
    const text = messageText(last?.content);
    if (last?.role === 'user' && text.startsWith('LOAD ')) out.call('load_tool', { name: text.slice(5) });
    else if (users.at(-1)?.startsWith('TWICE ') && !text.startsWith('Already')) out.call('load_tool', { name: users.at(-1)!.slice(6) });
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

test('the first request declares neither group: it has load_tool, the section and the output rule', async () => {
  loaded = (await harness.service.create(project)).sessionId;
  const [first] = await turn(loaded, 'hi');
  assert.ok(declaresNone(first!, [...SUBAGENTS, 'codemode']), first!.tools.join(','));
  assert.deepEqual(first!.loadable, ['subagents', 'codemode']);
  assert.deepEqual(section(first!), ['subagents', 'codemode']);
  assert.match(first!.system, /Tools that are not declared yet\. To use one, call load_tool with its name first\.\n- subagents: delegate a self-contained task/);
  assert.ok(first!.system.includes(`- ${OUTPUT_RULE}`));
  assert.ok(!first!.system.includes('subagent_send'), 'no rules of tools that are not declared');
  assert.ok(!first!.declarations.includes('Codemode:'), 'an inactive codemode adds nothing to other tools\' descriptions');
});

const BOTH = ['subagents', 'codemode'];

test('load_tool declares the group in the next request; the section and the loader stay as they were', async () => {
  const [call, next] = await turn(loaded, 'LOAD subagents');
  assert.ok(declaresNone(call!, SUBAGENTS));
  assert.match(next!.results[0]!, /^Declared: subagent, subagent_send, subagent_stop\. Call subagent in your next step\. Rules for it:\n- [\s\S]*pass it with subagent_send instead of starting a new subagent/, 'the rules arrive with the tools');
  assert.ok(declares(next!, SUBAGENTS), next!.tools.join(','));
  // pi keeps a run's sections as its first request had them.
  assert.equal(next!.system, call!.system);

  const [later] = await turn(loaded, 'again');
  assert.ok(declares(later!, SUBAGENTS) && !later!.tools.includes('codemode'));
  assert.match(later!.system, /<rules>\n[\s\S]*pass it with subagent_send[\s\S]*<\/rules>/, 'from the next user message the rules are in the prompt');
  assert.equal(later!.declarations, next!.declarations);
  // The prefix of every later request: the declarations change with the load, the rules once after it.
  const [last] = await turn(loaded, 'once more');
  assert.deepEqual([last!.system, last!.declarations], [later!.system, later!.declarations]);
  assert.deepEqual([section(later!), later!.loadable], [BOTH, BOTH]);
});

const lastOf = async (sessionId: string, role: string) => (await harness.service.entries(sessionId)).entries.findLast((e) => e.type === 'message' && (e.message as { role: string }).role === role)!;

test('a loaded group stays declared in a resumed session, a clone and a fork past the call; a fork before it has none', async () => {
  const [before] = await turn(loaded, 'before a restart');
  await killPi(harness, loaded);
  const [resumed] = await turn(loaded, 'after a restart');
  assert.equal(resumed!.system, before!.system);
  assert.equal(resumed!.declarations, before!.declarations);
  assert.ok(declares(resumed!, SUBAGENTS) && !resumed!.tools.includes('codemode'), resumed!.tools.join(','));

  const clone = await harness.service.fork(loaded, (await lastOf(loaded, 'assistant')).id);
  assert.equal(clone.mode, 'clone');
  const [cloned] = await turn(clone.sessionId, 'in the clone');
  assert.ok(declares(cloned!, SUBAGENTS), cloned!.tools.join(','));
  assert.deepEqual([section(cloned!), cloned!.loadable], [BOTH, BOTH]);

  // The last user message comes after the call, so the fork's branch still holds it.
  const fork = await harness.service.fork(loaded, (await lastOf(loaded, 'user')).id);
  assert.equal(fork.mode, 'fork');
  const [forked] = await turn(fork.sessionId, 'in the fork');
  assert.ok(declares(forked!, SUBAGENTS), forked!.tools.join(','));
  assert.deepEqual([section(forked!), forked!.loadable], [BOTH, BOTH]);

  const { entries } = await harness.service.entries(loaded);
  const firstUser = entries.find((e) => e.type === 'message' && (e.message as { role: string }).role === 'user')!;
  const early = await harness.service.fork(loaded, firstUser.id);
  const [fresh] = await turn(early.sessionId, 'before the call');
  assert.ok(declaresNone(fresh!, SUBAGENTS), fresh!.tools.join(','));
  assert.deepEqual([section(fresh!), fresh!.loadable], [BOTH, BOTH]);
});

test('with every group loaded the section and the loader are still the same, also after a restart and a setting that removes a group', async () => {
  const { sessionId } = await harness.service.create(project);
  await turn(sessionId, 'LOAD subagents');
  const [, next] = await turn(sessionId, 'LOAD codemode');
  assert.ok(declares(next!, [...SUBAGENTS, 'codemode', 'load_tool']), next!.tools.join(','));
  const [settled] = await turn(sessionId, 'done loading');
  assert.match(settled!.system, /- Use codemode to batch/);
  assert.equal(settled!.declarations, next!.declarations);
  await killPi(harness, sessionId);
  const [later] = await turn(sessionId, 'after a restart');
  assert.deepEqual([later!.system, later!.declarations], [settled!.system, settled!.declarations]);
  await harness.settings.updateAgent({ subagentDepth: 0 });
  await until(() => harness.service.status(sessionId) === 'idle', 'the restart');
  const [, off] = await turn(sessionId, 'LOAD subagents');
  assert.ok(declaresNone(off!, SUBAGENTS));
  assert.deepEqual([section(off!), off!.loadable], [BOTH, BOTH]);
  assert.match(off!.results.at(-1)!, /subagents is not available in this session/);
  await harness.settings.updateAgent({ subagentDepth: 1 });
});

test('a subagent has codemode declared when its caller loaded it', async () => {
  const { sessionId } = await harness.service.create(project);
  await turn(sessionId, 'LOAD codemode');
  const reqs = await turn(sessionId, 'SPAWN');
  const child = reqs.find((r) => r.first === 'CHILD look')!;
  assert.ok(child.tools.includes('codemode') && declaresNone(child, [...SUBAGENTS, 'load_tool']), child.tools.join(','));
  assert.equal(section(child), null);
});

test('a repeated load_tool call in the turn that loaded the group is answered, not failed', async () => {
  const { sessionId } = await harness.service.create(project);
  const reqs = await turn(sessionId, 'TWICE codemode');
  const [first, second] = reqs.at(-1)!.results;
  assert.match(first!, /^Declared: codemode\. Call codemode in your next step\. Rules for it:\n- Use codemode to batch/);
  assert.equal(second, 'Already declared: codemode. Call codemode in your next step.');
});

test('codemode off and subagent depth 0 leave nothing to load; the rule stays', async () => {
  await harness.settings.updateAgent({ codemode: 'off', subagentDepth: 0 });
  const { sessionId } = await harness.service.create(project);
  const [first] = await turn(sessionId, 'hi');
  assert.ok(declaresNone(first!, [...SUBAGENTS, 'codemode', 'load_tool']), first!.tools.join(','));
  assert.equal(section(first!), null);
  assert.ok(first!.system.includes(OUTPUT_RULE));
});

test('codemode only declares codemode alone, with the subagent tools ready for its scripts and nothing to load', async () => {
  await harness.settings.updateAgent({ codemode: 'only', subagentDepth: 1 });
  const { sessionId } = await harness.service.create(project);
  const [first] = await turn(sessionId, 'hi');
  assert.deepEqual(first!.tools, ['codemode']);
  assert.equal(section(first!), null);
  assert.match(first!.declarations, /subagent_send/, 'codemode lists the subagent tools');
  assert.ok(!first!.declarations.includes('load_tool'));
  await harness.settings.updateAgent({ codemode: 'on' });
});

test('a session without a folder gets the loader, the section and the output rule like a project', async () => {
  const { sessionId } = await harness.service.createNoFolder();
  const [first] = await turn(sessionId, 'hi');
  for (const tool of ['load_tool', 'bash']) assert.ok(first!.tools.includes(tool), first!.tools.join(','));
  assert.notEqual(section(first!), null);
  assert.ok(first!.system.includes(OUTPUT_RULE));
});
