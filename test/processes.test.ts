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
import type { SubagentSnapshot } from '../src/shared/subagents.ts';
import { SubagentService } from '../src/main/subagents.ts';
import { MAX_OUTPUT_READ, MAX_RUNNING, type ProcessSnapshot } from '../src/shared/processes.ts';
import { bashLimit, logTail } from '../pi-package/extensions/processes.ts';
import { messagesOf } from './helpers/entries.ts';
import { CODEMODE_TOOL } from '../src/shared/tool-namespaces.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer, type ScriptReply, type ScriptRequest } from './helpers/fake-openai.ts';
import { killPi, settledTurn, startHarness, type Harness } from './helpers/harness.ts';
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
let subagents: SubagentService;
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
  if (last?.role === 'user' && lastText.startsWith('PR_SCRIPT ')) return out.call(CODEMODE_TOOL, { code: lastText.slice(10) });
  if (last?.role === 'user' && lastText.startsWith('PR_CHILD')) return out.call('subagent', { prompt: lastText.slice(3), background: false });
  if (first === 'CHILDSCRIPT' && results.length === 0) return out.call('bash', { command: 'echo up; sleep 60' });
  if (first.startsWith('CHILD') && results.length === 0) {
    return out.call('bash', first === 'CHILDSERVER' ? { command: 'echo up; sleep 60', background: true } : { command: `echo begin; sleep ${first === 'CHILDLONG' || first === 'CHILDFAIL' ? 60 : 3}; echo RESULT`, timeout: 1 });
  }
  if (first === 'CHILDSERVER') return out.text('started');
  if (first === 'CHILDFAIL' || lastText === 'CHILD fail') return out.finish('content_filter');
  if (first === 'PR_FULL' && results.length === 0) {
    // In one message, so they start at the same time: each call waits a moment for a command that fails at once.
    out.chunk({ role: 'assistant', tool_calls: Array.from({ length: MAX_RUNNING }, (_, index) => ({ index, id: `call_full_${index}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'sleep 60', background: true }) } })) });
    return out.finish('tool_calls');
  }
  if (first === 'PR_FULL' && results.length === MAX_RUNNING) return out.call('bash', { command: 'echo begin; sleep 3; echo end', timeout: 1 });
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
    PR_LONG: { command: 'echo up; sleep 60' },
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
  subagents = new SubagentService(() => [harness.paths.sessionsDir], (id) => harness.service.processOf(id), (id) => harness.service.ensure(id));
  project = path.join(tmp, 'project');
  await mkdir(project);
});

function reported(sessionId: string, match: (p: ProcessSnapshot) => boolean): Promise<ProcessSnapshot> {
  return harness.service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'processes' && e.event.processes.some(match), 30_000)
    .then((e) => (e.event as { processes: ProcessSnapshot[] }).processes.find(match)!);
}

const idle = (sessionId: string) => until(() => harness.service.status(sessionId) === 'idle', 'the turn to end');

const turn = (sessionId: string, text: string) => settledTurn(harness, sessionId, text);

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
  assert.match(requests[from + 1]!.results.at(-1)!, new RegExp(`^begin\n\nStill running at its 1 s timeout, so it goes on in the background as ${snap.id}(?: \\(process group \\d+\\))?; its output goes to .*Never wait for it with sleep or by reading the log`));
  assert.equal((await ended).exitCode, 4);
  await until(() => requests.some((r) => r.users.at(-1)?.includes(`<background_result id="${snap.id}"`) === true), 'the woken turn');
  assert.match(requests.findLast((r) => r.users.at(-1)?.includes(snap.id))!.users.at(-1)!, /exited with code 4\.\nLast output:\nbegin\nend\n/);
  await idle(sessionId);
});

test('a command that ends within its timeout is an ordinary one', async () => {
  const before = (await processes.list(sessionId)).length;
  await turn(sessionId, 'PR_INTIME');
  assert.equal((await toolTexts(sessionId)).at(-1), 'in time\n');
  const listed = await processes.list(sessionId);
  assert.equal(listed.length, before, 'it is not listed');
  const logs = await readdir(path.dirname(processLogFile(harness.paths.sessionsDir, sessionId, 'bg-0000')));
  assert.equal(logs.length, listed.filter((p) => p.kind === 'bash').length, 'no log is kept of it');
});

test('a script\'s command past its timeout fails the call and goes on, and its end wakes the session', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const ended = reported(id, (p) => p.status === 'exited');
  await harness.service.prompt(id, `PR_SCRIPT const r = await tools.bash({ command: 'echo inscript; sleep 3; echo built', timeout: 1 });
    if (r.exit_code) return 'build failed'; return 'deploying';`, []);
  assert.equal((await ended).exitCode, 0);
  await until(() => requests.some((r) => r.first.includes('inscript') && r.users.at(-1)?.includes('<background_result')), 'the woken turn');
  const text = (await toolTexts(id)).at(-1)!;
  assert.match(text, /Script failed[^]*did not fail, do not start it again: still running at its 1 s timeout, it goes on in the background as bg-[^]*Output so far:\ninscript/);
  assert.doesNotMatch(text, /\n(deploying|build failed)/);
  assert.match(requests.findLast((r) => r.first.includes('inscript'))!.users.at(-1)!, /exited with code 0\.\nLast output:\ninscript\nbuilt/);
  await idle(id);
  await harness.service.close(id);
});

test('with Promise.allSettled the other calls of the script finish, and the model learns what goes on', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const running = reported(id, (p) => p.status === 'running');
  await turn(id, "PR_SCRIPT return await Promise.allSettled([tools.bash({ command: 'seq 1 5000; sleep 60', timeout: 1 }), tools.bash({ command: 'sleep 2; echo quick' })])");
  const { id: bg } = await running;
  const text = (await toolTexts(id)).at(-1)!;
  assert.match(text, /quick/);
  assert.match(text, new RegExp(`not in its output[^]*do not start it again[^]*as ${bg}`));
  assert.match(text, /Never wait for it with sleep or by reading the log\. [^]*you go on from there\. background_stop with this id stops it\.\nOutput so far:/, 'the whole instruction, although the output is long');
  assert.equal((await processes.stop(id, bg)).status, 'stopped');
  await harness.service.close(id);
});

/** The snapshots of the subagent a turn starts, as they are reported. */
function childOf(id: string, match: (s: SubagentSnapshot) => boolean): Promise<SubagentSnapshot> {
  return harness.service.waitFor('pi.event', (e) => e.sessionId === id && e.event.type === 'subagent' && match(e.event.snapshot), 30_000)
    .then((e) => (e.event as { snapshot: SubagentSnapshot }).snapshot);
}
const childRequests = () => requests.filter((r) => r.first.startsWith('CHILD'));

/** Starts a subagent and waits until it waits for its command, which it returns. */
async function childWaits(id: string): Promise<ProcessSnapshot> {
  const moved = reported(id, (p) => p.status === 'running' && p.subagent !== null);
  await harness.service.prompt(id, 'PR_CHILDLONG', []);
  const command = await moved;
  const from = childRequests().length;
  await until(() => childRequests().slice(from - 1).some((r) => r.results.length === 1), 'the reply that ends its turn');
  await sleep(500);
  return command;
}

test('a subagent works until its command that moved to the background ended, and its caller gets one reply, with the result', async () => {
  const { sessionId: id } = await harness.service.create(project);
  await turn(id, 'PR_CHILD');
  const seen = childRequests().at(-1)!;
  assert.match(seen.results[0]!, /Still running at its 1 s timeout, .* Your caller gets only your last reply/);
  assert.match(seen.users.at(-1)!, /exited with code 0\.\nLast output:\nbegin\nRESULT/);
  const text = (await toolTexts(id)).at(-1)!;
  assert.match(text, /status="idle"[^]*GOT [^]*RESULT/);
  assert.equal(text.split('<subagent_result').length, 2);
  await harness.service.close(id);
});

test('a subagent that waits for a command can be stopped, written to, and told that the user stopped the command', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const first = await childWaits(id);
  assert.equal(harness.service.status(id) === 'idle', false, 'it still works');
  const stopped = childOf(id, (s) => s.status === 'stopped');
  await subagents.stop(id, first.subagent!);
  await stopped;
  await idle(id);
  assert.match((await toolTexts(id)).at(-1)!, /status="stopped">\nThe user stopped it before it finished\.\n<\/subagent_result>/);
  await until(async () => (await processes.list(id)).find((p) => p.id === first.id)?.status === 'stopped', 'its command to end with it');
  const continued = childOf(id, (c) => c.id === first.subagent && c.status === 'idle');
  await subagents.send(id, first.subagent!, 'CHILD again');
  await continued;
  assert.match(childRequests().at(-1)!.users.join('\n'), new RegExp(`no longer running \\(they ended or were stopped since\\): ${first.id} `), 'it knows that its command is gone');
  await idle(id);

  const second = await childWaits(id);
  await Promise.all(['CHILD note', 'CHILD more'].map((text) => subagents.send(id, second.subagent!, text)));
  await until(() => childRequests().some((r) => r.users.includes('CHILD note') && r.users.includes('CHILD more')), 'both messages to reach it');
  assert.equal(harness.service.status(id) === 'idle', false, 'and it waits on');
  await processes.stop(id, second.id);
  await idle(id);
  assert.match((await toolTexts(id)).at(-1)!, /GOT [^]*was stopped by the user/);
  await harness.service.close(id);
});

test('a subagent whose model fails says so at once, although its command goes on', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const moved = reported(id, (p) => p.status === 'running' && p.subagent !== null);
  await turn(id, 'PR_CHILDFAIL');
  assert.match((await toolTexts(id)).at(-1)!, /status="error"[^]*It left commands running in the background: bg-/);
  assert.equal((await processes.stop(id, (await moved).id)).status, 'stopped', 'it still ran');

  const command = await childWaits(id);
  await subagents.send(id, command.subagent!, 'CHILD fail');
  await idle(id);
  assert.match((await toolTexts(id)).at(-1)!, /status="error"/, 'also in a later turn');
  await processes.stop(id, command.id);
  await harness.service.close(id);
});

test('a server a subagent started in the background does not keep its run going', async () => {
  const { sessionId: id } = await harness.service.create(project);
  await turn(id, 'PR_CHILDSERVER');
  assert.match((await toolTexts(id)).at(-1)!, /status="idle"[^]*started\n\[It left commands running in the background: bg-[a-z0-9]+ `echo up; sleep 60`\./);
  assert.match(childRequests().at(-1)!.results[0]!, /No message about it comes after your final reply/);
  await harness.service.close(id);
});

test('with no room in the background a command past its timeout runs to its end in the foreground', async () => {
  const { sessionId: id } = await harness.service.create(project);
  await turn(id, 'PR_FULL');
  assert.equal((await toolTexts(id)).at(-1), 'begin\nend\n');
  await harness.service.close(id);
});

test('a command without a timeout has one: it moves to the background', () => {
  const call = { background: false, inScript: false };
  assert.deepEqual(bashLimit(call), { timeout: 300, moveAt: 300_000 });
  assert.deepEqual(bashLimit({ ...call, inScript: true }), { timeout: 600, moveAt: 600_000 });
  assert.deepEqual(bashLimit({ ...call, background: true }), { timeout: undefined, moveAt: null }, 'a server may run for good');
  assert.deepEqual(bashLimit({ ...call, timeout: 900 }), { timeout: 900, moveAt: 900_000 });
  assert.deepEqual(bashLimit({ ...call, inScript: true, timeout: 900 }), { timeout: 900, moveAt: 900_000 });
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

test('after a crash the agent is told that a command may still run, and nothing stops it', { skip: !POSIX && 'process groups are POSIX' }, async () => {
  const { sessionId: id } = await harness.service.create(project);
  const running = reported(id, (p) => p.status === 'running' && p.pid !== null);
  await turn(id, 'PR_SERVER crash');
  const { id: bg, pid } = await running;
  await killPi(harness, id);
  try {
    await turn(id, 'after the crash');
    assert.ok(groupAlive(pid!));
    const note = requests.at(-1)!.users.find((u) => u.includes(bg))!;
    assert.match(note, new RegExp(`may still be running: ${bg} \`echo listening; sleep 60\` \\(process group ${pid}\\)`));
    assert.doesNotMatch(note, /no longer running/);
  } finally {
    process.kill(-pid!, 'SIGKILL');
  }
  await harness.service.close(id);
});

test('a subagent cut off while it waits for its command is interrupted, not done', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const command = await childWaits(id);
  await harness.service.close(id);
  await harness.service.ensure(id);
  const [child] = await subagents.list(id);
  assert.equal(child?.id, command.subagent);
  assert.equal(child?.status, 'stopped');
  await harness.service.close(id);
});

test('the agent reads that the user stopped its command, also one of a script', async () => {
  const { sessionId: id } = await harness.service.create(project);
  for (const [prompt, said] of [['PR_LONG', /up\n\n\nThe user stopped this command\.$/], ["PR_SCRIPT return await tools.bash({ command: 'echo up; sleep 60' })", /The user stopped this script\./]] as const) {
    const began = harness.service.waitFor('pi.event', (e) => e.sessionId === id && e.event.type === 'tool_execution_update' && e.event.toolName === 'bash', 30_000);
    await harness.service.prompt(id, prompt, []);
    await began;
    await sleep(500);
    await harness.service.abort(id);
    await idle(id);
    assert.match((await toolTexts(id)).at(-1)!, said);
  }
  const began = harness.service.waitFor('pi.event', (e) => e.sessionId === id && e.event.type === 'tool_execution_update', 30_000);
  await harness.service.prompt(id, 'PR_LONG again', []);
  await began;
  await harness.service.close(id);
  assert.doesNotMatch((await toolTexts(id)).at(-1)!, /The user stopped/, 'closing the app is not a stop of the command');
});

test('a subagent whose script failed meanwhile is not told that the user stopped it', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const works = childOf(id, (s) => s.activity?.kind === 'running');
  const stopped = childOf(id, (s) => s.status === 'stopped' && s.endedAt !== null);
  await harness.service.prompt(id, "PR_SCRIPT await Promise.all([tools.subagent({ prompt: 'CHILDSCRIPT', background: false }), tools.bash({ command: 'sleep 4' }).then(() => { throw new Error('sibling failed'); })])", []);
  const { file } = await works;
  await stopped;
  await idle(id);
  const said = async () => messagesOf((await subagents.entries(file!, 0)).entries).filter((m) => m.role === 'toolResult').map((m) => messageText(m.content)).join('\n');
  await until(async () => (await said()).includes('aborted'), 'the result of its command');
  assert.doesNotMatch(await said(), /The user stopped/);
  await harness.service.close(id);
});

test('a message to a subagent that works is in its snapshot until it reads it', async () => {
  const { sessionId: id } = await harness.service.create(project);
  const works = childOf(id, (s) => s.activity?.kind === 'running');
  await harness.service.prompt(id, 'PR_CHILD queue', []);
  const { id: child } = await works;
  const waits = childOf(id, (s) => s.queued.includes('CHILD hear'));
  await subagents.send(id, child, 'CHILD hear');
  await waits;
  await childOf(id, (s) => s.queued.length === 0 && s.status === 'running');
  await until(() => childRequests().some((r) => r.users.includes('CHILD hear')), 'it to read the message');
  await idle(id);
  await harness.service.close(id);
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
