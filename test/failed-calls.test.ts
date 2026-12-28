/** What the model is told about failed calls (edit-hints.ts, repeats.ts), against the real pi. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { editHint } from '../pi-package/extensions/edit-hints.ts';
import { REPEATS } from '../pi-package/extensions/repeats.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { CODEMODE_TOOL } from '../src/shared/tool-namespaces.ts';
import { fakeModelsJson, scriptCalling, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-failed-');
const SOURCE = 'class Parser:\n    def load(self, path):\n        data = open(path)\n        return data\n\n    def close(self):\n        pass\n';
const WRONG_INDENT = { path: 'parser.py', edits: [{ oldText: 'def load(self, path):\n  data = open(path)\n  return data', newText: 'x' }] };
const NOTE = /You made the same (\w+) call (\d+) times in a row/;
let requests: ScriptRequest[] = [];
let server: FakeServer;
let harness: Harness;
let project = '';

const textsOf = (request: ScriptRequest, role: string) => request.messages.filter((m) => m.role === role).map((m) => messageText(m.content));
const notes = () => textsOf(requests.at(-1)!, 'user').filter((text) => NOTE.test(text));

/** Calls by the first user message: the next one for every result so far, then a reply. */
const CALLS: Record<string, Array<[string, Record<string, unknown>]>> = {
  EDIT: [['edit', WRONG_INDENT]],
  SCRIPT: [[CODEMODE_TOOL, { code: scriptCalling('edit', WRONG_INDENT) }]],
  PARENT: [['subagent', { prompt: 'CHILD', background: false }]],
  CHILD: [['edit', WRONG_INDENT]],
  FAILING: Array.from({ length: REPEATS + 1 }, () => ['bash', { command: 'exit 3' }]),
  INVALID: Array.from({ length: REPEATS }, () => ['edit', { edits: [] }]),
  WORKING: Array.from({ length: REPEATS + 1 }, () => ['bash', { command: 'true' }]),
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
  await writeFile(path.join(project, 'parser.py'), SOURCE);
});

async function run(text: string): Promise<void> {
  requests = [];
  const { sessionId } = await harness.service.create(project);
  const settled = harness.service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'agent_settled', 30_000);
  await harness.service.prompt(sessionId, text, []);
  await settled;
  await harness.service.close(sessionId);
}

const HINT = /Could not find the exact text in parser\.py\.[^\n]*\nSimilar text is at lines 2-4 of the file; only whitespace or blank lines differ\. The file has:\n {4}def load\(self, path\):\n {8}data = open\(path\)\n {8}return data/;

test('a failed edit shows the lines it nearly matched, from a script and in a subagent too, and changes nothing', async () => {
  await run('EDIT');
  assert.match(textsOf(requests.at(-1)!, 'tool')[0]!, HINT);
  await run('SCRIPT');
  assert.match(textsOf(requests.at(-1)!, 'tool')[0]!, HINT);
  await run('PARENT');
  const child = requests.findLast((r) => textsOf(r, 'user')[0] === 'CHILD')!;
  assert.match(textsOf(child, 'tool')[0]!, HINT);
  assert.equal(await readFile(path.join(project, 'parser.py'), 'utf8'), SOURCE);
});

test(`the same call failing ${REPEATS} times in a row brings one note, also when pi rejects its arguments`, async () => {
  await run('FAILING');
  assert.deepEqual(notes().map((text) => NOTE.exec(text)!.slice(1)), [['bash', String(REPEATS)]]);
  await run('INVALID');
  assert.deepEqual(notes().map((text) => NOTE.exec(text)!.slice(1)), [['edit', String(REPEATS)]]);
});

test('calls that work, and failures with one between them, bring no note', async () => {
  await run('WORKING');
  assert.deepEqual(notes(), []);
  await run('MIXED');
  assert.deepEqual(notes(), []);
});

const missing = 'Could not find the exact text in a.py. The old text must match exactly including all whitespace and newlines.';

test('editHint: line numbers, blank lines, CRLF, several places, several edits', () => {
  assert.match(editHint(missing, ['2:    def load(self, path):\n3:        data = open(path)'], SOURCE)!, /at lines 2-3 .*your oldText has line numbers/);
  assert.match(editHint(missing, ['return data\ndef close(self):'], SOURCE)!, /at lines 4-6 /);
  assert.match(editHint(missing, ['data  =  open(path)'], SOURCE.replaceAll('\n', '\r\n'))!, /at line 3 .*\n {8}data = open\(path\)$/);
  assert.match(editHint(missing, ['if x:\n  run()'], 'if x:\n    run()\nif x:\n    run()\n')!, /starts at lines 1, 3 /);
  assert.match(editHint('Could not find edits[1] in a.py. The oldText must match', ['class Parser:', 'def  close(self):'], SOURCE)!, /at line 6 /);
  assert.equal(editHint('Found 2 occurrences of the text in a.py. The text must be unique.', ['b\n'], 'a\nb\nc\nb\n'), 'It starts at lines 2, 4.');
  const long = Array.from({ length: 60 }, (_, i) => `line ${i}`);
  assert.match(editHint(missing, [long.map((l) => `  ${l}`).join('\n')], long.join('\n'))!, /at lines 1-60 .*copy the text exactly\.$/);
});

test('editHint says nothing when it is not sure', () => {
  assert.equal(editHint(missing, ['def save(self):'], SOURCE), null);
  assert.equal(editHint(missing, ['  \n'], SOURCE), null);
  assert.equal(editHint('Could not edit file: a.py. File not found.', ['class Parser:'], SOURCE), null);
  assert.equal(editHint('Operation aborted', ['class Parser:'], SOURCE), null);
});
