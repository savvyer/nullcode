/** The system prompt as the fake server received it; `SPAWN` makes the model start a subagent with a `systemPrompt` of its own. */
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { worktreePrompt } from '../src/main/pi/launch.ts';
import { OUTPUT_RULE } from '../src/shared/more-tools.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { BASH_RULE, envSection, PREAMBLE, preamble, rulesSection, SUBAGENT_PREAMBLE, WEB_PREAMBLE } from '../src/shared/prompt.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { makeRepo } from './helpers/git.ts';
import { killPi, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

interface Req { first: string; system: string; systemMessages: number; tools: string[] }

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-prompt-');
const requests: Req[] = [];
let server: FakeServer;
let harness: Harness;
let project = '';

before(async () => {
  server = await startFakeOpenAI((req, out) => {
    const last = req.messages.at(-1);
    const first = messageText(req.messages.find((m) => m.role === 'user')?.content);
    requests.push({ first, system: req.system, systemMessages: req.messages.filter((m) => m.role === 'system' || m.role === 'developer').length, tools: req.tools });
    if (last?.role === 'user' && messageText(last.content) === 'SPAWN') out.call('subagent', { prompt: 'CHILD look', systemPrompt: 'Reply as a reviewer.', background: false });
    else out.text('ok');
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  await mkdir(path.join(tmp, 'project'));
  project = await realpath(path.join(tmp, 'project'));
});

/** The requests of one turn. */
async function turn(sessionId: string, text: string, worktree = false): Promise<Req[]> {
  const from = requests.length;
  await harness.service.prompt(sessionId, text, [], { worktree });
  await until(() => requests.length > from && harness.service.status(sessionId) === 'idle', `the turn "${text}"`);
  return requests.slice(from);
}

const ENV = /<env>\nDate: \d{4}-\d{2}-\d{2}\nSystem: (macOS|Windows|Linux) \(\w+\)\nShell: [^\n]+\n<\/env>$/;

test('the texts: a web preamble for web-only subagents, rules without pi\'s own, the shell by platform', () => {
  assert.equal(preamble(['read', 'bash'], false), PREAMBLE);
  assert.equal(preamble(['read', 'bash'], true), SUBAGENT_PREAMBLE);
  assert.equal(preamble(['web_search', 'web_fetch'], true), WEB_PREAMBLE);
  assert.equal(preamble([], true), WEB_PREAMBLE);
  assert.equal(preamble(['web_search'], false), PREAMBLE);
  assert.match(PREAMBLE, /^You are a coding agent in nullcode, a desktop app\. .* stay under about 120 words: that is a ceiling, not a target\. .* not how much you read, run or check\.$/);
  assert.equal(PREAMBLE.length, 910);
  // The word ceiling is for replies to the user; a subagent's reply is all its caller sees.
  assert.ok(!SUBAGENT_PREAMBLE.includes('120 words') && SUBAGENT_PREAMBLE.endsWith('Be concise and show file paths clearly.'));
  // Only a session whose answers come from the web is asked for links.
  assert.match(WEB_PREAMBLE, /^You are an assistant in nullcode, a desktop app\. Give the shortest reply that fully answers the question\. .* stay under about 200 words: that is a ceiling, not a target\. .* When you used the web, give the links to your sources\.$/);
  assert.equal(WEB_PREAMBLE.length, 802);
  assert.ok(!PREAMBLE.includes('sources'));

  const guidelines = { bash: ['You can inspect PI_* environment variables for current model and session details.', ' Rule A '], edit: ['Rule B', 'Rule A'], grep: ['Not declared'] };
  assert.equal(rulesSection(['bash', 'edit'], guidelines, ['Rule C', 'Rule B']), `- ${BASH_RULE}\n- Rule A\n- Rule B\n- Rule C`);
  assert.equal(rulesSection(['bash', 'grep', 'edit'], guidelines, []), '- Rule A\n- Not declared\n- Rule B', 'with a file tool pi drops the bash rule too');
  assert.equal(rulesSection(['web_search'], guidelines, []), null);
  assert.equal(rulesSection(['edit'], { edit: ['Use edit for targeted changes.', 'Each edits[].oldText must exactly and uniquely match the original file.'] }, []), '- Use edit for targeted changes.');

  const now = new Date(2026, 0, 5, 23, 59);
  assert.equal(envSection({ now, platform: 'darwin', arch: 'arm64', shell: '' }), 'Date: 2026-01-05\nSystem: macOS (arm64)\nShell: bash');
  assert.equal(envSection({ now, platform: 'linux', arch: 'x64', shell: '/usr/bin/zsh' }), 'Date: 2026-01-05\nSystem: Linux (x64)\nShell: zsh');
  assert.equal(envSection({ now, platform: 'win32', arch: 'x64', shell: 'C:\\Program Files\\Git\\bin\\bash.exe' }), 'Date: 2026-01-05\nSystem: Windows (x64)\nShell: Git Bash');
  assert.equal(envSection({ now, platform: 'win32', arch: 'x64', shell: '' }), 'Date: 2026-01-05\nSystem: Windows (x64)\nShell: Git Bash');
  assert.equal(envSection({ now, platform: 'win32', arch: 'x64', shell: 'C:\\msys64\\usr\\bin\\zsh.exe' }), 'Date: 2026-01-05\nSystem: Windows (x64)\nShell: zsh');
  assert.equal(envSection({ now, platform: 'freebsd', arch: 'x64', shell: null }), 'Date: 2026-01-05\nSystem: freebsd (x64)');
});

let session = '';

test('a project session gets nullcode\'s prompt: no pi, no tool list, no docs; the rules, then the date and system last', async () => {
  session = (await harness.service.create(project)).sessionId;
  const [first] = await turn(session, 'hi');
  const system = first!.system;
  assert.equal(first!.systemMessages, 1);
  assert.ok(system.startsWith(`${PREAMBLE}\n\n<model>\n`), system.slice(0, 300));
  assert.ok(!/\bpi\b|PI_/i.test(system.replaceAll(project, '')), 'pi is not mentioned');
  assert.ok(!/<docs>|<tools>|\n- (read|bash|edit): /.test(system), 'no docs and no list of tools');
  const rules = /<rules>\n([\s\S]*?)\n<\/rules>/.exec(system)?.[1] ?? '';
  assert.match(rules, /^- Use read to examine files/m);
  assert.match(rules, /^- Use edit for targeted changes/m);
  assert.ok(rules.includes(`- ${OUTPUT_RULE}`));
  assert.ok(rules.split('\n').every((line) => line.startsWith('- ')), rules);
  assert.match(system, ENV);
});

test('a later turn, a restart, a clone and a fork send the same prompt, as one message', async () => {
  const [first] = requests;
  const [next] = await turn(session, 'again');
  await killPi(harness, session);
  const [resumed] = await turn(session, 'after a restart');
  const { entries } = await harness.service.entries(session);
  const last = (role: string) => entries.findLast((e) => e.type === 'message' && (e.message as { role: string }).role === role)!;
  const [cloned] = await turn((await harness.service.fork(session, last('assistant').id)).sessionId, 'in the clone');
  const [forked] = await turn((await harness.service.fork(session, last('user').id)).sessionId, 'in the fork');
  for (const req of [next, resumed, cloned, forked]) assert.deepEqual([req!.system, req!.systemMessages], [first!.system, 1]);
});

test('a session resumed on another day is told the new date, in a patch of the env section alone', async () => {
  await harness.index.refresh();
  const file = harness.index.get(session)!.file;
  await harness.service.close(session);
  const today = /Date: (\d{4}-\d{2}-\d{2})/.exec(requests[0]!.system)![1]!;
  const saved = await readFile(file, 'utf8');
  assert.ok(saved.includes(`Date: ${today}`));
  await writeFile(file, saved.replaceAll(`Date: ${today}`, 'Date: 2020-02-02'));

  const [resumed] = await turn(session, 'a day later');
  assert.ok(!resumed!.system.includes('2020-02-02') && resumed!.system.includes(`Date: ${today}`), resumed!.system.slice(-300));
  const patches = (await readFile(file, 'utf8')).split('\n').filter(Boolean).map((line) => JSON.parse(line) as { type: string; message?: { role: string; sections?: Record<string, string | null> } })
    .filter((e) => e.type === 'message' && e.message?.role === 'system').map((e) => Object.keys(e.message!.sections ?? {}));
  assert.deepEqual(patches.at(-1), ['env']);
  assert.ok(patches.length > 1 && patches[0]!.includes('rules'));
});

test('a session without a folder gets the same preamble, rules and env as a project', async () => {
  const { sessionId } = await harness.service.createNoFolder();
  const [first] = await turn(sessionId, 'hi');
  assert.ok(first!.system.startsWith(PREAMBLE), first!.system.slice(0, 300));
  assert.match(first!.system, /<rules>/);
  assert.match(first!.system, ENV);
});

test('a worktree session is still told where it works', async () => {
  const repo = await realpath(await makeRepo(path.join(tmp, 'repo')));
  const { sessionId } = await harness.service.create(repo);
  const [first] = await turn(sessionId, 'Fix the login form', true);
  await harness.index.refresh();
  const cwd = harness.index.get(sessionId)!.cwd;
  const addendum = worktreePrompt({ branch: `nullcode/${path.basename(cwd)}`, project: repo }, cwd);
  assert.ok(first!.system.startsWith(`${PREAMBLE}\n\n<addendum>\n${addendum}\n</addendum>\n\n<project_context>\n`), first!.system.slice(0, 900));
  assert.match(first!.system, ENV);
});

test('skills and context files come from the project and the app\'s own folder, never from the home folder or a folder above the project', async () => {
  const skill = async (dir: string, name: string) => {
    await mkdir(path.join(dir, name), { recursive: true });
    await writeFile(path.join(dir, name, 'SKILL.md'), `---\nname: ${name}\ndescription: A test skill\n---\nDo things.\n`);
  };
  // The harness makes `tmp` the home folder.
  const above = path.join(tmp, 'above');
  const repo = await makeRepo(path.join(above, 'mono'));
  const pkg = path.join(repo, 'pkg');
  const plain = path.join(above, 'plain');
  await Promise.all([mkdir(path.join(pkg, '.pi'), { recursive: true }), mkdir(path.join(plain, '.pi'), { recursive: true })]);
  const files = [[tmp, 'IN-HOME'], [above, 'IN-ABOVE'], [repo, 'IN-REPO'], [pkg, 'IN-PKG'], [plain, 'IN-PLAIN'], [harness.paths.agentDir, 'IN-APP']] as const;
  for (const [dir, text] of files) await writeFile(path.join(dir, 'AGENTS.md'), text);
  await skill(path.join(tmp, '.agents', 'skills'), 'home-skill');
  await skill(path.join(above, '.agents', 'skills'), 'above-skill');
  await skill(path.join(repo, '.agents', 'skills'), 'repo-skill');
  await skill(path.join(pkg, '.pi', 'skills'), 'pkg-skill');
  await skill(path.join(harness.paths.agentDir, 'skills'), 'app-skill');
  const marks = (req: Req) => ['IN-APP', 'IN-HOME', 'IN-ABOVE', 'IN-REPO', 'IN-PKG', 'IN-PLAIN', 'home-skill', 'above-skill', 'repo-skill', 'pkg-skill', 'app-skill'].filter((mark) => req.system.includes(mark));

  const inRepo = await realpath(pkg);
  await harness.settings.setTrust(inRepo, true);
  const { sessionId } = await harness.service.create(inRepo);
  const all = await turn(sessionId, 'SPAWN');
  const expected = ['IN-APP', 'IN-REPO', 'IN-PKG', 'repo-skill', 'pkg-skill', 'app-skill'];
  assert.deepEqual(marks(all[0]!), expected);
  assert.deepEqual(marks(all.find((r) => r.first.startsWith('CHILD'))!), expected, 'a subagent');

  await harness.settings.setTrust(await realpath(plain), true);
  const plainSession = (await harness.service.create(await realpath(plain))).sessionId;
  const [outside] = await turn(plainSession, 'hi');
  assert.deepEqual(marks(outside!), ['IN-APP', 'IN-PLAIN', 'app-skill'], 'a project outside a repository');
  const listed = (await harness.service.commands(plainSession)).flatMap((c) => (c.source === 'skill' ? [c.name] : []));
  assert.deepEqual(listed, ['skill:app-skill'], 'nor are they offered as commands');
  // A home folder kept in git is not the repository of the projects in it.
  await makeRepo(tmp);
  const [dotfiles] = await turn((await harness.service.create(await realpath(plain))).sessionId, 'hi');
  assert.deepEqual(marks(dotfiles!), ['IN-APP', 'IN-PLAIN', 'app-skill'], 'a home folder under git');
});

test('a subagent gets the preamble without the reply ceiling and the same rules, then what it is told as a subagent and its own systemPrompt', async () => {
  const { sessionId } = await harness.service.create(project);
  const all = await turn(sessionId, 'SPAWN');
  const child = all.find((r) => r.first.startsWith('CHILD'))!;
  assert.ok(child.system.startsWith(`${SUBAGENT_PREAMBLE}\n\n<addendum>\nYou are a subagent`), child.system.slice(0, 300));
  assert.match(child.system, /\n\nReply as a reviewer\.\n<\/addendum>/);
  assert.match(child.system, /<rules>\n[\s\S]*- Use edit for targeted changes/);
  assert.ok(!/<docs>|<tools>|inside pi/.test(child.system));
  assert.match(child.system, ENV);
  // The rules of a group arrive with the user message after the one that loaded it.
  assert.ok(!all.at(-1)!.system.includes('subagent_send'));
  const [later] = await turn(sessionId, 'and now');
  assert.match(/<rules>\n([\s\S]*?)\n<\/rules>/.exec(later!.system.slice(later!.system.lastIndexOf('<rules>')))![1]!, /subagent_send/);
});

