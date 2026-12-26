/** The checkpoints extension on a stub of pi; its commands and records against the real pi are in test/pi-host.test.ts. */
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createCheckpoints, toolFile, windowsShellPath } from '../pi-package/extensions/checkpoints.ts';
import { CHECKPOINT_ENTRY, LIST_COMMAND, MAX_SNAPSHOT_BYTES, REVERT_COMMAND, REVERT_ENTRY, type CheckpointInfo, type CheckpointRecord } from '../src/shared/checkpoints.ts';
import { encodeArg } from '../src/shared/extension-rpc.ts';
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

test('the recorded file is the one pi writes or edits', async () => {
  const cwd = await tempDir('nullcode-checkpoints-');
  const at = (name: string) => path.join(cwd, name);
  await writeFile(at('a b.txt'), '');
  await writeFile(at('it\u2019s.txt'), '');
  assert.equal(await toolFile('write', '@types/a.ts', cwd), at('@types/a.ts'));
  assert.equal(await toolFile('write', 'a\u3000b.txt', cwd), at('a\u3000b.txt'));
  assert.equal(await toolFile('edit', 'a\u3000b.txt', cwd), at('a b.txt'));
  assert.equal(await toolFile('edit', pathToFileURL(at('a\u3000b.txt')).href, cwd), at('a b.txt'));
  assert.equal(await toolFile('edit', "it's.txt", cwd), at('it\u2019s.txt'));
  assert.equal(await toolFile('edit', 'a\u3000c.txt', cwd), at('a\u3000c.txt'));
  await writeFile(at('a\u3000b.txt'), '');
  assert.equal(await toolFile('edit', 'a\u3000b.txt', cwd), at('a\u3000b.txt'), 'the name as written wins');
});

test('a revert to a checkpoint undoes every later change of the file at once', async () => {
  const cwd = await tempDir('nullcode-checkpoints-');
  process.env[SESSIONS_DIR_ENV] = path.join(cwd, 'sessions');
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
  const entries: Array<{ type: string; customType?: string; data?: unknown }> = [];
  createCheckpoints(() => 'session')({
    on: (name: string, handler: never) => handlers.set(name, handler),
    registerCommand: (name: string, command: { handler: never }) => commands.set(name, command.handler),
    appendEntry: (customType: string, data: unknown) => entries.push({ type: 'custom', customType, data }),
  } as never);
  let answer = '';
  const ctx = { cwd, isIdle: () => true, sessionManager: { getBranch: () => entries, getSessionId: () => 'session' }, ui: { notify: (text: string) => { answer = text; } } };
  const nonce = '0123456789abcdef0123456789abcdef';
  const ask = async (command: string, arg?: unknown) => {
    await commands.get(command)!([nonce, ...(arg ? [encodeArg(arg)] : [])].join(' '), ctx);
    return JSON.parse(answer.slice(answer.indexOf('{'))) as { ok: boolean; code?: string; checkpoints: CheckpointInfo[] };
  };
  const file = path.join(cwd, 'a.txt');
  const write = async (id: string, text: string) => {
    const event = { toolCallId: id, toolName: 'write', input: { path: 'a.txt' } };
    await handlers.get('tool_call')!(event, ctx);
    await writeFile(file, text);
    await handlers.get('tool_result')!(event, ctx);
  };
  await writeFile(file, 'zero');
  await write('one', '1');
  await write('again', '2');
  await write('again', '3');
  const listed = (await ask(LIST_COMMAND)).checkpoints;
  assert.deepEqual(listed.map((c) => c.toolCallId), ['one', 'again', 'again']);
  const [one, two, three] = listed.map((c) => c.id);
  assert.equal(new Set([one, two, three]).size, 3, 'a server may give two calls one id');

  assert.equal((await ask(REVERT_COMMAND, { checkpointId: two })).ok, true);
  assert.equal(await readFile(file, 'utf8'), '1', 'both later changes are gone');
  assert.deepEqual(entries.filter((e) => e.customType === REVERT_ENTRY).map((e) => (e.data as { checkpointId: string }).checkpointId), [two, three]);
  assert.equal((await ask(REVERT_COMMAND, { checkpointId: three })).code, 'not-found', 'a reverted one is not reverted again');
  await rm(file);
  assert.equal((await ask(REVERT_COMMAND, { checkpointId: one })).code, 'conflict');
  assert.equal((await ask(REVERT_COMMAND, { checkpointId: one, force: true })).ok, true);
  assert.equal(await readFile(file, 'utf8'), 'zero');
  assert.equal(entries.filter((e) => e.customType === CHECKPOINT_ENTRY).length, 3);
});
