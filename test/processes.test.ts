/**
 * Background processes against the real pi. The server tells the scenarios apart by the first user
 * message of a request; commands are POSIX shell, which Git Bash runs on Windows too.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { isProcessLog, samePath } from '../src/main/fs-util.ts';
import { incompleteTail, ProcessService, readLog } from '../src/main/processes.ts';
import { processLogFile } from '../src/main/session-paths.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { MAX_OUTPUT_READ, type ProcessSnapshot } from '../src/shared/processes.ts';
import { bashLimit, logTail } from '../pi-package/extensions/processes.ts';
import { messagesOf } from './helpers/entries.ts';
import { CODEMODE_TOOL } from '../src/shared/tool-namespaces.ts';
import { fakeModelsJson, scriptCalling, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-processes-');
const requests: Array<{ first: string; users: string[]; tools: string[]; results: string[] }> = [];
let server: FakeServer;
let harness: Harness;
let processes: ProcessService;
let project = '';
const POSIX = process.platform !== 'win32';

/** `stop:<id>` in a user message asks for background_stop of that id. */
async function answer(req: ScriptRequest, out: ScriptReply): Promise<void> {
  const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
  const results = req.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content));
  const first = users[0] ?? '';
  requests.push({ first, users, tools: req.tools, results });
  const last = req.messages.at(-1);
  const lastText = messageText(last?.content);
  const stopId = /^stop:((?:bg|sa)-[a-z0-9]+)$/.exec(lastText)?.[1];
  if (stopId) return out.call('background_stop', { id: stopId });
  // A script's call keeps pi's timeout: the script needs the call's final result.
  if (last?.role === 'user' && lastText === 'PR_SCRIPT') return out.call(CODEMODE_TOOL, { code: scriptCalling('bash', { command: 'echo inscript; sleep 5', timeout: 1 }) });
  if (last?.role !== 'user' || !users.at(-1)?.startsWith('PR_')) return out.text(lastText.includes('<background_result') ? `GOT ${lastText}` : 'ok');
  const command: Record<string, unknown> = {
    PR_BG: { command: 'echo start; sleep 2; echo done; exit 3', background: true },
    PR_FAST: { command: 'echo quick; exit 2', background: true },
    PR_SERVER: { command: 'echo listening; sleep 60', background: true },
    PR_LEFT: { command: 'sleep 60 >/dev/null 2>&1 &' },
    PR_FAILLEFT: { command: 'sleep 60 >/dev/null 2>&1 & echo oops; exit 3' },
    PR_SLOW: { command: 'echo begin; sleep 3; echo end; exit 4', timeout: 1 },
    PR_STUBBORN: { command: 'echo up; (trap "" TERM; exec sleep 60) >/dev/null 2>&1; echo after', background: true },
    PR_ANDEARLY: { command: 'sleep 60 >/dev/null 2>&1 & echo started', background: true },
    PR_ANDLATE: { command: 'sleep 60 >/dev/null 2>&1 & sleep 2; echo bye', background: true },
    PR_INTIME: { command: 'echo in time', timeout: 30 },
  };
  const key = Object.keys(command).find((k) => users.at(-1)!.startsWith(k));
  out.call('bash', command[key!]);
}

before(async () => {
  server = await startFakeOpenAI(answer);
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  processes = new ProcessService(() => [harness.paths.sessionsDir], (id) => harness.service.processOf(id));
  project = path.join(tmp, 'project');
  await mkdir(project);
});

function reported(sessionId: string, match: (p: ProcessSnapshot) => boolean): Promise<ProcessSnapshot> {
  return harness.service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'processes' && e.event.processes.some(match), 30_000)
    .then((e) => (e.event as { processes: ProcessSnapshot[] }).processes.find(match)!);
}

const idle = (sessionId: string) => until(() => harness.service.status(sessionId) === 'idle', 'the turn to end');

/** Sends a prompt and waits for the turn it starts to settle. */
async function turn(sessionId: string, text: string): Promise<void> {
  const settled = harness.service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'agent_settled', 30_000);
  await harness.service.prompt(sessionId, text, []);
  await settled;
}

const toolTexts = async (sessionId: string) => messagesOf((await harness.service.entries(sessionId)).entries).filter((m) => m.role === 'toolResult').map((m) => messageText(m.content));

const groupAlive = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };

let sessionId = '';

test('a background command returns at once with its first output, and its end wakes the session with the last output', async () => {
  ({ sessionId } = await harness.service.create(project));
  const ended = reported(sessionId, (p) => p.status === 'exited');
  await harness.service.prompt(sessionId, 'PR_BG', []);
  await until(() => requests.some((r) => r.first === 'PR_BG' && r.results.length === 1), 'the tool result');
  const [result] = requests.find((r) => r.first === 'PR_BG' && r.results.length === 1)!.results;
  assert.match(result!, /^start\n\nStill running in the background as (bg-[a-z0-9]+)(?: \(process group \d+\))?; its output goes to /, 'no process group on Windows');
  const id = /as (bg-[a-z0-9]+)/.exec(result!)![1]!;

  const snap = await ended;
  assert.equal(snap.id, id);
  assert.equal(snap.exitCode, 3);
  assert.equal(snap.kind, 'bash');
  assert.ok(snap.log && samePath(snap.log, processLogFile(harness.paths.sessionsDir, sessionId, id)), snap.log ?? 'no log');
  assert.ok(isProcessLog(harness.paths.sessionsDir, snap.log));
  await until(() => requests.some((r) => r.first === 'PR_BG' && r.users.some((u) => u.includes('<background_result'))), 'the woken turn');
  const woken = requests.find((r) => r.first === 'PR_BG' && r.users.some((u) => u.includes('<background_result')))!.users.at(-1)!;
  assert.match(woken, /`echo start; sleep 2; echo done; exit 3` exited with code 3\.\nLast output:\nstart\ndone\nFull output: /);
  await idle(sessionId);

  const out = await processes.output(snap.log, 0);
  assert.equal(out.text, 'start\ndone\n');
  assert.deepEqual(await processes.output(snap.log, out.next), { text: '', from: out.next, next: out.next });
  assert.throws(() => processes.output(path.join(tmp, 'elsewhere.log'), 0), /not the log of a background process/);
});

test('a background command that fails at once returns its result like any command and wakes nobody', async () => {
  const before = requests.length;
  await turn(sessionId, 'PR_FAST');
  const texts = await toolTexts(sessionId);
  assert.equal(texts.at(-1), 'quick\n\n\nCommand exited with code 2', 'as pi words it');
  await sleep(300);
  assert.ok(!requests.slice(before).some((r) => r.users.at(-1)?.includes('<background_result')), 'no message about it');
  const listed = await processes.list(sessionId);
  assert.equal(listed.filter((p) => p.status === 'exited').length, 2, 'it is listed all the same');
});

test('a running process keeps its pi from the idle stop; the user stops it and the agent gets a note without a turn', async () => {
  const running = reported(sessionId, (p) => p.status === 'running' && p.command.includes('listening'));
  await turn(sessionId, 'PR_SERVER');
  const { id } = await running;
  await harness.settings.update({ idleStopMinutes: 5 });
  const proc = harness.service.processOf(sessionId)!;
  assert.ok(proc.held && !proc.busy, 'held, not busy');
  await harness.service.sweepIdle();
  assert.equal(harness.service.processOf(sessionId), proc, 'not stopped while the process runs');

  const before = requests.length;
  const stopped = await processes.stop(sessionId, id);
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.stoppedBy, 'user');
  await sleep(300);
  assert.equal(requests.length, before, 'a stop by the user starts no turn');
  const notes = (await harness.service.entries(sessionId)).entries.filter((e) => e.type === 'custom_message');
  assert.match(messageText((notes.at(-1) as { content: unknown }).content), /`echo listening; sleep 60` was stopped by the user/);
});

test('background_stop ends a process the agent started, and an unknown id lists the running ones', async () => {
  const running = reported(sessionId, (p) => p.status === 'running');
  await turn(sessionId, 'PR_SERVER again');
  const { id } = await running;
  const stopped = reported(sessionId, (p) => p.id === id && p.status === 'stopped');
  await turn(sessionId, `stop:${id}`);
  assert.equal((await stopped).stoppedBy, 'agent');
  assert.equal((await toolTexts(sessionId)).at(-1), `Stopped ${id}.`);
  await turn(sessionId, 'stop:bg-nothere');
  assert.equal((await toolTexts(sessionId)).at(-1), 'No background command or subagent bg-nothere is running. None is running.');
  await turn(sessionId, 'stop:sa-nothere');
  assert.equal((await toolTexts(sessionId)).at(-1), 'No background command or subagent sa-nothere is running. None is running.');
});

test('a foreground command still running at its timeout goes on in the background and reports its end', async () => {
  const moved = reported(sessionId, (p) => p.status === 'running' && p.command.includes('echo begin'));
  const ended = reported(sessionId, (p) => p.status === 'exited' && p.command.includes('echo begin'));
  const from = requests.length;
  await harness.service.prompt(sessionId, 'PR_SLOW', []);
  const snap = await moved;
  await until(() => requests.length > from + 1, 'the tool result');
  assert.equal(requests[from + 1]!.results.length, requests[from]!.results.length + 1);
  assert.match(requests[from + 1]!.results.at(-1)!, new RegExp(`^begin\n\nStill running at its 1 s timeout, so it goes on in the background as ${snap.id}(?: \\(process group \\d+\\))?; its output goes to .*A message with its last output arrives when it ends`));
  assert.equal((await ended).exitCode, 4);
  await until(() => requests.some((r) => r.users.at(-1)?.includes(`<background_result id="${snap.id}"`) === true), 'the woken turn');
  assert.match(requests.findLast((r) => r.users.at(-1)?.includes(snap.id))!.users.at(-1)!, /exited with code 4\.\nLast output:\nbegin\nend\n/);
  await idle(sessionId);
});

test('a command that ends within its timeout is an ordinary one, and a script\'s call stops at its timeout', async () => {
  const before = (await processes.list(sessionId)).length;
  await turn(sessionId, 'PR_INTIME');
  assert.equal((await toolTexts(sessionId)).at(-1), 'in time\n');
  await turn(sessionId, 'PR_SCRIPT');
  assert.match((await toolTexts(sessionId)).at(-1)!, /inscript[\s\S]*Command timed out after 1 seconds/);
  const listed = await processes.list(sessionId);
  assert.equal(listed.length, before, 'neither is listed');
  assert.ok(!listed.some((p) => p.command.includes('inscript')));
  const logs = await readdir(path.dirname(processLogFile(harness.paths.sessionsDir, sessionId, 'bg-0000')));
  assert.equal(logs.length, listed.filter((p) => p.kind === 'bash').length, 'no log is kept of either');
});

test('a command without a timeout has one: it moves to the background, and ends where nothing could await it', () => {
  const call = { background: false, inScript: false, subagent: false };
  assert.deepEqual(bashLimit(call), { timeout: 300, moveAt: 300_000 });
  assert.deepEqual(bashLimit({ ...call, inScript: true }), { timeout: 600, moveAt: null });
  assert.deepEqual(bashLimit({ ...call, subagent: true }), { timeout: 600, moveAt: null });
  assert.deepEqual(bashLimit({ ...call, background: true }), { timeout: undefined, moveAt: null }, 'a server may run for good');
  assert.deepEqual(bashLimit({ ...call, timeout: 900 }), { timeout: 900, moveAt: 900_000 });
  assert.deepEqual(bashLimit({ ...call, subagent: true, timeout: 900 }), { timeout: 900, moveAt: 900_000 });
  assert.deepEqual(bashLimit({ ...call, inScript: true, timeout: 900 }), { timeout: 900, moveAt: null });
  assert.deepEqual(bashLimit({ ...call, timeout: -1 }), { timeout: -1, moveAt: null }, 'pi reports an invalid one');
});

test('a process a command left running is listed, stopped with its group, and ends with its pi', { skip: !POSIX && 'process groups are POSIX' }, async () => {
  const left = reported(sessionId, (p) => p.kind === 'left' && p.status === 'running');
  await turn(sessionId, 'PR_LEFT');
  const snap = await left;
  assert.match((await toolTexts(sessionId)).at(-1)!, /\[It left processes running in the background as bg-[a-z0-9]+ \(process group \d+\)/);
  assert.equal(snap.log, null);
  assert.ok(groupAlive(snap.pid!));
  assert.equal((await processes.stop(sessionId, snap.id)).status, 'stopped');
  assert.ok(!groupAlive(snap.pid!), 'its group is gone');

  // One more, left for the end of pi.
  const again = reported(sessionId, (p) => p.kind === 'left' && p.status === 'running' && p.id !== snap.id);
  await turn(sessionId, 'PR_LEFT again');
  const second = await again;
  // Its pid is known once the shell runs.
  const server2 = reported(sessionId, (p) => p.status === 'running' && p.kind === 'bash' && p.pid !== null);
  await turn(sessionId, 'PR_SERVER third');
  const bash = await server2;
  await harness.service.close(sessionId);
  // Gone once the system reaped them: the shell was pi's child.
  await until(() => !groupAlive(second.pid!) && !groupAlive(bash.pid!), 'pi to end them when it quit');
});

test('a command that fails also names what it left running', { skip: !POSIX && 'process groups are POSIX' }, async () => {
  const { sessionId: id } = await harness.service.create(project);
  const left = reported(id, (p) => p.kind === 'left' && p.status === 'running');
  await turn(id, 'PR_FAILLEFT');
  const snap = await left;
  assert.match((await toolTexts(id)).at(-1)!, new RegExp(`^oops[\\s\\S]*code 3[\\s\\S]*running in the background as ${snap.id} `));
  await processes.stop(id, snap.id);
  await harness.service.close(id);
});

test('a stop ends children that outlive the shell, and the process counts as running until then', { skip: !POSIX && 'process groups are POSIX' }, async () => {
  const { sessionId: id } = await harness.service.create(project);
  const running = reported(id, (p) => p.status === 'running' && p.pid !== null);
  await turn(id, 'PR_STUBBORN');
  const { id: bg, pid } = await running;
  const asked = Date.now();
  const stopped = await processes.stop(id, bg);
  assert.equal(stopped.status, 'stopped');
  assert.ok(stopped.endedAt! - asked > 900, 'the child got its time to end');
  // The killed child may be there until the system reaps it.
  await until(() => !groupAlive(pid!), 'the group to end');
  await harness.service.close(id);
});

test('what a background command leaves running with & is listed, whether it ends early or late', { skip: !POSIX && 'process groups are POSIX' }, async () => {
  const { sessionId: id } = await harness.service.create(project);
  const early = reported(id, (p) => p.kind === 'left' && p.status === 'running');
  await turn(id, 'PR_ANDEARLY');
  const first = await early;
  assert.match((await toolTexts(id)).at(-1)!, new RegExp(`^started\\n\\n\\[It left processes running in the background as ${first.id} \\(process group ${first.pid}\\)`));

  const late = reported(id, (p) => p.kind === 'left' && p.status === 'running' && p.id !== first.id);
  await turn(id, 'PR_ANDLATE');
  const second = await late;
  await until(() => requests.some((r) => r.users.at(-1)?.includes('<background_result') === true && r.users.at(-1)!.includes(`as ${second.id} (process group ${second.pid})`)), 'the result to name what was left');
  await idle(id);
  for (const left of [first, second]) {
    await processes.stop(id, left.id);
    assert.ok(!groupAlive(left.pid!), left.id);
  }
  await harness.service.close(id);
});

test('after a restart the agent is told which of its processes are gone', { skip: !POSIX && 'needs the scenario above' }, async () => {
  const before = requests.length;
  await turn(sessionId, 'after restart');
  const request = requests.slice(before).find((r) => r.users.includes('after restart'))!;
  const note = request.users.find((u) => u.includes('no longer running'));
  assert.ok(note, request.users.join('\n'));
  assert.match(note, /bg-[a-z0-9]+ `echo listening; sleep 60`/);
  await turn(sessionId, 'once more');
  assert.equal(requests.at(-1)!.users.filter((u) => u.includes('no longer running')).length, 1, 'told once');
});

test('logs are read in whole characters, and only their end when they are long', async () => {
  const file = path.join(tmp, 'read.log');
  await writeFile(file, Buffer.from('añb€', 'utf8'));
  assert.equal(incompleteTail(Buffer.from('añb€', 'utf8').subarray(0, 6)), 2, 'two bytes of € came');
  assert.equal(incompleteTail(Buffer.from('añb€', 'utf8')), 0);
  assert.deepEqual(await readLog(file, 0), { text: 'añb€', from: 0, next: 7 });
  await writeFile(file, `${'x'.repeat(MAX_OUTPUT_READ)}\nlast line\n`);
  const tail = await readLog(file, 0);
  assert.equal(tail.text, 'last line\n');
  assert.equal(tail.from, MAX_OUTPUT_READ + 1);
  assert.deepEqual(await readLog(path.join(tmp, 'missing.log'), 5), { text: '', from: 0, next: 0 });
  await writeFile(file, '\u001b[32mgreen\u001b[0m\n10%\r50%\r100%\n');
  assert.equal(logTail(file), 'green\n100%');
  await writeFile(file, `first\n${'€'.repeat(3000)}ERR\n`);
  assert.match(logTail(file), /^€{1300,}ERR$/, 'the end of a long last line, in whole characters');
  await writeFile(file, `${'x'.repeat(5000)}\nlast\n`);
  assert.equal(logTail(file), 'last', 'no partial line before others');
  assert.ok(existsSync(file));
});
