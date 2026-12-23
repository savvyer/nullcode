import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { LineDecoder } from '../src/main/pi/jsonl.ts';
import { mapPiError, RpcClient } from '../src/main/pi/rpc-client.ts';
import type { PiEvent } from '../src/shared/pi-types.ts';

test('LineDecoder splits on LF only and survives partial lines and split UTF-8', () => {
  const decoder = new LineDecoder();
  const record = JSON.stringify({ type: 'x', text: 'a b c ünï 😀' });
  const bytes = Buffer.from(`${record}\r\n{"type":"y"}\n{"type":"z"`);
  const lines: string[] = [];
  for (let i = 0; i < bytes.length; i += 3) lines.push(...decoder.push(bytes.subarray(i, i + 3)));
  assert.deepEqual(lines, [record, '{"type":"y"}']);
  assert.equal(JSON.parse(lines[0]!).text, 'a b c ünï 😀');
  assert.equal(decoder.end(), '{"type":"z"');
});

test('LineDecoder handles a multi-megabyte line in many chunks', () => {
  const decoder = new LineDecoder();
  const big = JSON.stringify({ type: 'big', data: 'x'.repeat(5 * 1024 * 1024) });
  const buf = Buffer.from(`${big}\n`);
  let out: string[] = [];
  for (let i = 0; i < buf.length; i += 64 * 1024) out = out.concat(decoder.push(buf.subarray(i, i + 64 * 1024)));
  assert.equal(out.length, 1);
  assert.equal(out[0]!.length, big.length);
});

test('LineDecoder rejects a line over its bound', () => {
  const decoder = new LineDecoder(10);
  assert.throws(() => decoder.push('x'.repeat(11)), /longer than 10 bytes/);
  assert.deepEqual(decoder.push('ok\n'), ['ok']);
});

function client() {
  const stdin = new PassThrough();
  const sent: Array<Record<string, unknown>> = [];
  const decoder = new LineDecoder();
  stdin.on('data', (chunk: Buffer) => {
    for (const line of decoder.push(chunk)) sent.push(JSON.parse(line) as Record<string, unknown>);
  });
  return { rpc: new RpcClient(stdin, 't'), sent };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('requests are correlated by id, also when answered out of order', async () => {
  const { rpc, sent } = client();
  const a = rpc.request('get_state', {});
  const b = rpc.request('get_commands', {});
  await tick();
  assert.deepEqual(sent.map((s) => s['type']), ['get_state', 'get_commands']);
  const [idA, idB] = sent.map((s) => s['id'] as string);
  assert.notEqual(idA, idB);
  rpc.handleLine(JSON.stringify({ id: idB, type: 'response', command: 'get_commands', success: true, data: { commands: [] } }));
  rpc.handleLine(JSON.stringify({ id: idA, type: 'response', command: 'get_state', success: true, data: { sessionId: 's' } }));
  assert.deepEqual(await b, { ok: true, value: { commands: [] } });
  assert.deepEqual(await a, { ok: true, value: { sessionId: 's' } });
});

test('a missing-key prompt failure becomes no-api-key', async () => {
  const { rpc, sent } = client();
  const p = rpc.request('prompt', { message: 'hi' });
  await tick();
  rpc.handleLine(JSON.stringify({ id: sent[0]!['id'], type: 'response', command: 'prompt', success: false, error: 'No API key found for opencode-go.\n\nUse /login ...' }));
  const result = await p;
  assert.equal(result.ok, false);
  assert.equal(!result.ok && result.error.code, 'no-api-key');
  assert.equal(!result.ok && result.error.detail?.['provider'], 'opencode-go');
});

test('pi error messages map to typed codes', () => {
  assert.equal(mapPiError('set_model', 'Model not found: opencode-go/x').code, 'model-not-found');
  assert.equal(mapPiError('prompt', "Agent is already processing. Specify streamingBehavior ('steer' or 'followUp') to queue the message.").code, 'busy');
  assert.equal(mapPiError('compact', 'Nothing to compact (session too small)').code, 'pi-error');
});

test('timeouts and close resolve pending requests with typed failures', async () => {
  const { rpc } = client();
  const slow = await rpc.request('get_state', {}, 20);
  assert.equal(!slow.ok && slow.error.code, 'timeout');
  const pending = rpc.request('get_state', {});
  rpc.close({ code: 'pi-exited', message: 'pi exited (1)' });
  const closed = await pending;
  assert.equal(!closed.ok && closed.error.code, 'pi-exited');
  const after = await rpc.request('get_state', {});
  assert.equal(!after.ok && after.error.code, 'pi-exited');
});

test('non-response records are events; garbage lines are ignored', () => {
  const { rpc } = client();
  const events: PiEvent[] = [];
  rpc.onEvent((e) => events.push(e));
  rpc.handleLine('not json');
  rpc.handleLine('42');
  rpc.handleLine('');
  rpc.handleLine(JSON.stringify({ type: 'agent_start' }));
  rpc.handleLine(JSON.stringify({ type: 'response', id: 'unknown', success: true }));
  assert.deepEqual(events, [{ type: 'agent_start' }]);
});

test('the client is busy until an accepted prompt has its turn, and drained once nothing follows', async () => {
  const { rpc, sent } = client();
  let drained = 0;
  rpc.onDrained(() => drained++);
  const answer = (data: unknown) => rpc.handleLine(JSON.stringify({ id: sent.at(-1)!['id'], type: 'response', success: true, data }));
  const chain = rpc.request('get_state', {}).then(() => rpc.request('prompt', { message: 'hi' }));
  await tick();
  answer({ sessionId: 's' });
  await tick();
  assert.equal(drained, 0, 'the next request followed at once');
  answer({ disposition: 'started' });
  await chain;
  await tick();
  assert.deepEqual([rpc.pending, rpc.busy, drained], [0, true, 0]);
  rpc.handleLine(JSON.stringify({ type: 'agent_start' }));
  assert.equal(rpc.busy, false);
  const command = rpc.request('prompt', { message: '/nc-x' });
  await tick();
  answer({ disposition: 'handled' });
  await command;
  await tick();
  assert.deepEqual([rpc.busy, drained], [false, 1]);
});
