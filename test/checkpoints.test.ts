/** The checkpoints extension on a stub of pi; its commands and records against the real pi are in test/pi-host.test.ts. */
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { createCheckpoints, windowsShellPath } from '../pi-package/extensions/checkpoints.ts';
import { MAX_SNAPSHOT_BYTES, type CheckpointRecord } from '../src/shared/checkpoints.ts';
import { SESSIONS_DIR_ENV } from '../src/shared/session-data.ts';
import { tempDir } from './helpers/temp.ts';

test('a call that changed nothing is not recorded, also for a file without a snapshot', async () => {
  const cwd = await tempDir('nullcode-checkpoints-');
  process.env[SESSIONS_DIR_ENV] = path.join(cwd, 'sessions');
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  const records: CheckpointRecord[] = [];
  createCheckpoints(() => 'session')({
    on: (name: string, handler: never) => handlers.set(name, handler),
    registerCommand: () => {},
    appendEntry: (_type: string, record: CheckpointRecord) => records.push(record),
  } as never);
  const call = async (toolName: string, file: string, run: () => Promise<unknown>) => {
    const event = { toolCallId: file, toolName, input: { path: file } };
    await handlers.get('tool_call')!(event, { cwd });
    await run();
    await handlers.get('tool_result')!(event, { cwd });
    return records.splice(0).map((r) => [r.path, r.skipped]);
  };
  const nothing = async () => {};
  const big = path.join(cwd, 'big.txt');
  await writeFile(big, Buffer.alloc(MAX_SNAPSHOT_BYTES + 1));
  await mkdir(path.join(cwd, 'dir'));
  await writeFile(path.join(cwd, 'small.txt'), 'a');

  assert.deepEqual(await call('edit', 'big.txt', nothing), []);
  assert.deepEqual(await call('write', 'dir', nothing), []);
  assert.deepEqual(await call('edit', 'small.txt', nothing), []);
  assert.deepEqual(await call('write', 'missing.txt', nothing), []);
  assert.deepEqual(await call('edit', 'big.txt', () => writeFile(big, Buffer.alloc(MAX_SNAPSHOT_BYTES + 2))), [[big, 'too-large']]);
  assert.deepEqual(await call('write', 'small.txt', () => writeFile(path.join(cwd, 'small.txt'), 'b')), [[path.join(cwd, 'small.txt'), undefined]]);
});

test('drive paths of Windows shells are read as pi reads them', () => {
  for (const [input, expected] of [
    ['/c/a/b.txt', 'C:\\a\\b.txt'], ['/mnt/d/a', 'D:\\a'], ['/cygdrive/e/a', 'E:\\a'], ['/c', 'C:\\'],
    ['/mnt/data/a', '/mnt/data/a'], ['//c/share', '//c/share'], ['/c/a\\b', '/c/a\\b'], ['c/a', 'c/a'],
  ] as const) assert.equal(windowsShellPath(input), expected);
});
