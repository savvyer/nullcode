import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { messageText } from '../src/shared/pi-types.ts';
import { fakeModelsJson, namespaces, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-web-');
const requests: Array<{ first: string; tools: string[]; toolResults: string[]; system: string }> = [];
let server: FakeServer;
let harness: Harness;
let project = '';

async function answer(req: ScriptRequest, out: ScriptReply): Promise<void> {
  const first = messageText(req.messages.find((m) => m.role === 'user')?.content ?? '');
  const toolResults = req.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content));
  requests.push({ first, tools: req.tools, toolResults, system: req.system });
  if (first.startsWith('WEB_LOCAL') && toolResults.length === 0) out.call('web_fetch', { urls: ['http://localhost:8080/admin'] });
  else if (first.startsWith('WEB_SUB') && toolResults.length === 0) out.call('subagent', { prompt: 'CHILD hi', background: false });
  else out.text('done');
}

before(async () => {
  server = await startFakeOpenAI(answer);
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = path.join(tmp, 'project');
  await mkdir(project);
});

async function turn(kind: 'project' | 'nofolder', prompt: string): Promise<typeof requests> {
  const { sessionId } = kind === 'project' ? await harness.service.create(project) : await harness.service.createNoFolder();
  const since = requests.length;
  await harness.service.prompt(sessionId, prompt, []);
  await until(() => requests.slice(since).some((r) => r.first === prompt) && harness.service.status(sessionId) === 'idle', prompt);
  return requests.slice(since);
}

test('projects, sessions without a folder and subagents get the web tools', async () => {
  const sub = await turn('project', 'WEB_SUB go');
  const web = (r: (typeof requests)[number]) => namespaces(r.system)?.includes('web') === true;
  assert.ok(web(sub[0]!) && sub[0]!.tools.includes('bash'), sub[0]!.system);
  assert.ok(web(sub.find((r) => r.first === 'CHILD hi')!), 'the subagent');
  const noFolder = await turn('nofolder', 'WEB_CHAT hi');
  assert.ok(web(noFolder[0]!) && noFolder[0]!.tools.includes('bash'), noFolder[0]!.system);
});

test('a local URL is refused inside pi, before any request', async () => {
  const calls = await turn('nofolder', 'WEB_LOCAL go');
  assert.match(calls.at(-1)!.toolResults[0]!, /localhost is local or private; web_fetch cannot reach it/);
});

test('with the setting off no session has them', async () => {
  await harness.settings.updateAgent({ webTools: false });
  for (const kind of ['nofolder', 'project'] as const) {
    const [first] = await turn(kind, `WEB_OFF ${kind}`);
    assert.ok(!first!.tools.some((t) => t.startsWith('web_')) && !namespaces(first!.system)?.includes('web'), first!.system);
  }
});
