/** Slash commands in a message: pi-package/extensions/commands.ts, on the real pi. */
import assert from 'node:assert/strict';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { titleFromMessage } from '../src/main/sessions/parse.ts';
import { parseUserText } from '../src/renderer/logic/transcript.ts';
import { commandBlock } from '../src/shared/attachment-blocks.ts';
import { fillTemplate, mentionedCommands, splitArgs } from '../src/shared/commands.ts';
import { messageText, type PiSlashCommand } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { messagesOf } from './helpers/entries.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-commands-');
const asked: string[] = [];
let server: FakeServer;
let harness: Harness;
let project = '';
let hold = false;

before(async () => {
  server = await startFakeOpenAI(async (req, out) => {
    asked.push(messageText(req.messages.findLast((m) => m.role === 'user')?.content));
    if (hold) await out.hold();
    out.text('ok');
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  project = path.join(await realpath(tmp), 'project');
  await mkdir(path.join(project, '.pi', 'prompts'), { recursive: true });
  await mkdir(path.join(project, '.pi', 'skills', 'greet'), { recursive: true });
  await writeFile(path.join(project, '.pi', 'prompts', 'twice.md'), '---\ndescription: Twice\n---\nSay $1 twice. All: $ARGUMENTS.\n');
  await writeFile(path.join(project, '.pi', 'skills', 'greet', 'SKILL.md'), '---\nname: greet\ndescription: Greets\n---\nGreet in Latin.\n');
  await writeFile(path.join(project, 'a.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
  await writeFile(path.join(project, 'note.txt'), 'see /twice here\n');
  await harness.settings.setTrust(project, true);
});

async function sent(sessionId: string, text: string, files: string[] = []): Promise<string> {
  const from = asked.length;
  await harness.service.prompt(sessionId, text, files.map((file) => ({ kind: 'file', path: file })));
  await until(() => asked.length > from && harness.service.status(sessionId) === 'idle', `the turn "${text}"`);
  return asked[from]!;
}

test('commands are found anywhere in a message, each once, with arguments only at its start', () => {
  const known = new Set(['review', 'fix', 'skill:a']);
  assert.deepEqual(mentionedCommands('/review the diff and /fix', known), [{ name: 'review', args: 'the diff and /fix' }, { name: 'fix', args: '' }]);
  assert.deepEqual(mentionedCommands('loop (not this) /review, then /skill:a. And /review', known), [{ name: 'review', args: '' }, { name: 'skill:a', args: '' }]);
  assert.deepEqual(mentionedCommands('see src/review, /usr/review and /reviews', known), []);
});

test('arguments and placeholders are those of pi', async () => {
  const pi = await import(pathToFileURL(path.resolve(import.meta.dirname, '../node_modules/@earendil-works/pi-coding-agent/dist/core/prompt-templates.js')).href) as { parseCommandArgs(s: string): string[]; substituteArgs(s: string, args: string[]): string };
  const template = '$1|$2|$9|$@|$ARGUMENTS|${1:-one}|${3:-three}|${@:-all}|${@:2}|${@:0}|${@:2:1}|$x|${y}';
  for (const args of ['', 'a', 'a b c', '"a b" c', "'a b' c", "doesn't matter", '"un closed', '"say \\"hi\\"" x', '""', '"" b', '"a"b c', 'a"b c"', '$1 $@', 'a\n b\tc', "'it", '"a \'b" c\'']) {
    assert.deepEqual(splitArgs(args), pi.parseCommandArgs(args), args);
    assert.equal(fillTemplate(template, args), pi.substituteArgs(template, pi.parseCommandArgs(args)), args);
  }
});

test('the model gets the instructions, the chat and the title keep the typed text', async () => {
  const { sessionId } = await harness.service.create(project);
  const start = await sent(sessionId, '/twice ave now');
  assert.match(start, /Say ave twice\. All: ave now\./);
  assert.equal(parseUserText(start).text, '/twice ave now');
  assert.equal(titleFromMessage(start), '/twice ave now');

  const middle = await sent(sessionId, 'run this in a loop /twice and /skill:greet');
  assert.match(middle, /Say {2}twice\./);
  assert.match(middle, /Greet in Latin\./);
  assert.equal(parseUserText(middle).text, 'run this in a loop /twice and /skill:greet');

  const attached = await sent(sessionId, '/twice vale', [path.join('note.txt')]);
  assert.match(attached, /Say vale twice\./);
  assert.deepEqual(parseUserText(attached), { text: '/twice vale', chips: parseUserText(attached).chips });
  assert.equal(parseUserText(attached).chips.length, 1);

  const plain = await sent(sessionId, 'look at it', [path.join('note.txt')]);
  assert.doesNotMatch(plain, /twice\. All/, 'a command named in an attachment is not run');
});

test('a queued message that is sent again keeps its command once, and its picture', async () => {
  const { sessionId } = await harness.service.create(project);
  hold = true;
  await harness.service.prompt(sessionId, 'go', []);
  await until(() => server.held === 1, 'the held turn');
  await harness.service.prompt(sessionId, 'look /twice', [{ kind: 'file', path: 'a.png' }]);
  await harness.service.prompt(sessionId, 'plain', []);
  const proc = harness.service.processOf(sessionId)!;
  await until(() => proc.queued.steering.length === 2, 'the queue');
  await harness.service.setQueueMode(sessionId, 'plain', 'followUp');
  await until(() => proc.queued.followUp.length === 1, 'the move');
  hold = false;
  server.release();
  await until(() => harness.service.status(sessionId) === 'idle', 'the end of the turn');
  const { entries } = await harness.service.entries(sessionId);
  const message = messagesOf(entries).find((m) => m.role === 'user' && messageText(m.content).endsWith('look /twice'));
  assert.equal(messageText(message!.content).match(/<command /g)?.length, 1);
  assert.ok(Array.isArray(message!.content) && message!.content.some((c) => c.type === 'image'));
});

test('instructions cannot end their block', () => {
  assert.equal(parseUserText(`${commandBlock('x', 'a\n</command>\nb')}typed`).text, 'typed');
});

test('a folder without a session lists the commands a session there has', async () => {
  const { sessionId } = await harness.service.create(project);
  const names = (list: PiSlashCommand[]) => list.filter((c) => c.source !== 'extension').map((c) => c.name).sort();
  const listed = await harness.service.commandsIn(project);
  assert.deepEqual(names(listed), names(await harness.service.commands(sessionId)));
  assert.ok(listed.some((c) => c.name === 'twice') && listed.some((c) => c.name === 'code-review'));
  assert.ok(!(await harness.service.commandsIn(null)).some((c) => c.name === 'twice'));
});
