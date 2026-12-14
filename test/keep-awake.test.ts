import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { keepAwake } from '../src/main/keep-awake.ts';
import type { HostEvents, PiProcess } from '../src/main/pi/host.ts';
import { Emitter } from '../src/shared/emitter.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

let server: FakeServer;
let harness: Harness;
after(async () => {
  await harness?.close();
  await server?.close();
});
const tmp = await tempDir('nullcode-awake-');

/** A blocker that counts how many are held. */
function blocker() {
  const state = { held: 0, taken: 0 };
  return { state, block: () => { state.held++; state.taken++; return () => { state.held--; }; } };
}

test('one blocker is held while any process is busy or compacting', () => {
  const host = Object.assign(new Emitter<HostEvents>(), { processes: [] as PiProcess[] });
  const a = { busy: false, compacting: false };
  const b = { busy: false, compacting: false };
  host.processes = [a, b] as PiProcess[];
  const { state, block } = blocker();
  keepAwake(host, block);
  const status = () => host.emit('status', { process: a as PiProcess });

  status();
  assert.equal(state.held, 0, 'idle processes let the computer sleep');
  a.busy = true;
  status();
  b.compacting = true;
  status();
  assert.deepEqual(state, { held: 1, taken: 1 });
  a.busy = false;
  status();
  assert.equal(state.held, 1, 'the other one still compacts');
  b.compacting = false;
  status();
  assert.equal(state.held, 0);
});

test('a real turn holds the blocker until it settles', async () => {
  server = await startFakeOpenAI();
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
  const project = path.join(tmp, 'project');
  await mkdir(project);
  const { state, block } = blocker();
  keepAwake(harness.host, block);
  const { sessionId } = await harness.service.create(project);
  assert.equal(state.held, 0);
  await harness.service.prompt(sessionId, 'SCENARIO_HOLD a long turn', []);
  await until(() => server.held === 1, 'the held reply');
  assert.equal(state.held, 1);
  server.release();
  await until(() => harness.service.status(sessionId) === 'idle' && state.held === 0, 'the released blocker');
  assert.equal(state.taken, 1);
});

test('a settings change during /compact restarts pi only after it', async () => {
  // Small enough that two turns have something to compact.
  await harness.settings.updateAgent({ keepRecentTokens: 1 });
  const { sessionId } = await harness.service.create(path.join(tmp, 'project'));
  const turn = async (text: string) => {
    const before = server.requests.length;
    await harness.service.prompt(sessionId, text, []);
    await until(() => server.requests.length > before && harness.service.status(sessionId) === 'idle', `the turn "${text}"`);
  };
  // The summary request quotes the conversation, so it is held too.
  await harness.service.prompt(sessionId, 'SCENARIO_HOLD first', []);
  await until(() => server.held === 1, 'the held reply');
  server.release();
  await until(() => harness.service.status(sessionId) === 'idle', 'the first turn');
  const second = turn('second');
  await until(() => server.held === 1, 'the held second reply');
  server.release();
  await second;
  const proc = harness.service.processOf(sessionId)!;
  const compacted = harness.service.compact(sessionId);
  await until(() => server.held === 1 && proc.compacting, 'the held summary');
  await harness.service.restartAll();
  assert.equal(harness.service.processOf(sessionId), proc, 'the compaction goes on');
  server.release();
  await compacted;
  await until(() => !!harness.service.processOf(sessionId) && harness.service.processOf(sessionId) !== proc, 'the pending restart');
});
