/** Errors of tool calls a codemode script did not return (script-errors.ts), against the real pi. */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { messageText } from '../src/shared/pi-types.ts';
import { CODEMODE_TOOL } from '../src/shared/tool-namespaces.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-script-errors-');
const NOTE = 'are not in its output';
let server: FakeServer;
let harness: Harness;
let project = '';
let result = '';

before(async () => {
  // The user's message is the script; the reply after its result ends the turn. A subagent runs what follows CHILD.
  server = await startFakeOpenAI(async (req, out) => {
    const last = req.messages.at(-1);
    if (last?.role === 'tool') {
      result = messageText(last.content);
      out.text('done');
    } else out.call(CODEMODE_TOOL, { code: messageText(last?.content).replace(/^CHILD /, '') });
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = path.join(tmp, 'project');
  await mkdir(project);
});

async function run(script: string): Promise<string> {
  result = '';
  const { sessionId } = await harness.service.create(project);
  const settled = harness.service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'agent_settled', 30_000);
  await harness.service.prompt(sessionId, script, []);
  await settled;
  await harness.service.close(sessionId);
  return result;
}

test('errors lost in Promise.allSettled reach the model, each once', async () => {
  const text = await run('return await Promise.allSettled([tools.bash("ls"), tools.bash("ls"), tools.read({ path: "missing.txt" })])');
  assert.match(text, /"reason":\{\}/, 'as pi shows them');
  assert.ok(text.includes(NOTE), text);
  assert.equal(text.split('expected object, got string').length - 1, 1, text);
  assert.match(text, /\nread: [^\n]*missing\.txt|\nread: ENOENT/);
});

test('nothing is added when the script shows the error, fails with it, or calls nothing that fails', async () => {
  assert.ok(!(await run('return (await Promise.allSettled([tools.bash("ls")])).map((r) => r.reason.message)')).includes(NOTE));
  const thrown = await run('return await tools.bash("ls")');
  assert.match(thrown, /expected object, got string/);
  assert.ok(!thrown.includes(NOTE), thrown);
  assert.ok(!(await run('return await tools.bash({ command: "true" })')).includes(NOTE));
});

test('the reason of a command that printed a lot and was stopped is kept', async () => {
  const text = await run('return await Promise.allSettled([tools.bash({ command: "seq 1 20000; sleep 5", timeout: 1 })])');
  assert.ok(text.includes(NOTE), text.slice(0, 300));
  assert.match(text, /Command timed out after 1 seconds/);
  assert.ok(text.length < 1500, String(text.length));
});
