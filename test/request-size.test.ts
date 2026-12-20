import assert from 'node:assert/strict';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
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
 * the model needs before its first call. Every other tool is declared nowhere: its namespace is one
 * line of the system prompt, and a script reads its API on demand (src/shared/tool-namespaces.ts).
 */
const BUDGETS: Record<string, { tools: RegExp; max: number }> = {
  // With codemode active pi adds to read's and bash's descriptions what a script's call resolves to.
  builtIn: { tools: /^(read|bash|background_stop|edit|write)$/, max: 3700 },
  // pi's: its description is not ours to shorten. Measured without the path of pi's docs, which differs between machines.
  codemode: { tools: /^codemode$/, max: 1400 },
};
/** nullcode's own prompt (src/shared/prompt.ts) with pi's `model` and `codemode` sections; 2,782 when measured. */
const SYSTEM_PROMPT_MAX = 2900;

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
    sizes[group] = sizes[group]! + JSON.stringify(declaration).replace(/[^\s"]*codemode\.md/g, '').length;
  }
  // Without the project's path (pi reports realpaths, with forward slashes in the prompt), whose
  // length differs between machines.
  const system = request.system.replaceAll((await realpath(project)).replaceAll('\\', '/'), '').length;
  for (const [group, { max }] of Object.entries(BUDGETS)) assert.ok(sizes[group]! > 0 && sizes[group]! <= max, `${group} tools: ${sizes[group]} characters, budget ${max}`);
  assert.ok(system > 0 && system <= SYSTEM_PROMPT_MAX, `system prompt: ${system} characters, budget ${SYSTEM_PROMPT_MAX}`);
});
