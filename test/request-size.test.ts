import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { messageText } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-size-');
let server: FakeServer;
let harness: Harness;
let first: ScriptRequest | undefined;

before(async () => {
  server = await startFakeOpenAI((req, out) => {
    first ??= req;
    out.text('done');
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
});

/**
 * Characters of JSON a group's tool declarations may take in the first request, a little above
 * what they take now. Every request of every session carries them: raise a budget only for text
 * the model needs before its first call; the rest can be returned on demand, as `browser help` is.
 */
const BUDGETS: Record<string, { tools: RegExp; max: number }> = {
  builtIn: { tools: /^(read|bash|edit|write|grep|find|ls)$/, max: 3400 },
  browser: { tools: /^browser$/, max: 2100 },
  subagents: { tools: /^subagent/, max: 3900 },
  tasks: { tools: /^task_/, max: 1750 },
  web: { tools: /^web_/, max: 1400 },
  codemode: { tools: /^codemode$/, max: 1850 },
};
// Holds the project's path, whose length differs between machines.
const SYSTEM_PROMPT_MAX = 5600;

test('the first request of a default project session stays within its size budgets', async () => {
  const project = path.join(tmp, 'project');
  await mkdir(project);
  const { sessionId } = await harness.service.create(project);
  await harness.service.prompt(sessionId, 'hi', []);
  await until(() => first !== undefined && harness.service.status(sessionId) === 'idle', 'the first request');
  const request = first!;

  const sizes = Object.fromEntries(Object.keys(BUDGETS).map((group) => [group, 0]));
  for (const declaration of request.declarations) {
    const name = declaration.function.name;
    const group = Object.keys(BUDGETS).find((g) => BUDGETS[g]!.tools.test(name));
    assert.ok(group, `tool ${name} belongs to no budget group: add it to one`);
    sizes[group] = sizes[group]! + JSON.stringify(declaration).length;
  }
  const system = request.messages.filter((m) => m.role === 'system' || m.role === 'developer').map((m) => messageText(m.content)).join('').length;
  assert.deepEqual(request.tools.filter((name) => name.startsWith('browser')), ['browser'], 'the browser is one tool');
  for (const [group, { max }] of Object.entries(BUDGETS)) assert.ok(sizes[group]! > 0 && sizes[group]! <= max, `${group} tools: ${sizes[group]} characters, budget ${max}`);
  assert.ok(system > 0 && system <= SYSTEM_PROMPT_MAX, `system prompt: ${system} characters, budget ${SYSTEM_PROMPT_MAX}`);
});
