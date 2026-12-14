import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { after, test } from 'node:test';
import { keepAwake } from '../src/main/keep-awake.ts';
import type { HostEvents, PiProcess } from '../src/main/pi/host.ts';
import { Emitter } from '../src/shared/emitter.ts';
import type { PiEvent } from '../src/shared/pi-types.ts';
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

test('one blocker is held while any process works: a turn, a subagent or a compaction', () => {
  const host = Object.assign(new Emitter<HostEvents>(), { processes: [] as PiProcess[] });
  const a = { busy: false, phase: 'ready' } as { busy: boolean; phase: string };
  const b = { busy: false, phase: 'ready' } as { busy: boolean; phase: string };
  host.processes = [a, b] as unknown as PiProcess[];
  const { state, block } = blocker();
  keepAwake(host, block);
  const status = (p: typeof a) => host.emit('status', { process: p as unknown as PiProcess });
  const event = (p: typeof a, type: string) => host.emit('event', { process: p as unknown as PiProcess, event: { type } as PiEvent });

  status(a);
  assert.equal(state.held, 0, 'idle processes let the computer sleep');
  a.busy = true;
  status(a);
  b.busy = true;
  status(b);
  assert.deepEqual(state, { held: 1, taken: 1 });
  a.busy = false;
  status(a);
  assert.equal(state.held, 1, 'the other one still works');
  b.busy = false;
  event(b, 'subagent');
  assert.equal(state.held, 0, 'the last background subagent ended');

  event(a, 'compaction_start');
  assert.equal(state.held, 1);
  event(a, 'compaction_end');
  assert.equal(state.held, 0);
  event(a, 'compaction_start');
  a.phase = 'exited';
  host.processes = [b] as unknown as PiProcess[];
  status(a);
  assert.equal(state.held, 0, 'a process that died while compacting holds nothing');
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
