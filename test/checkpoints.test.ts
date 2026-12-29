/** The checkpoints extension on a stub of pi; its commands and records against the real pi are in test/pi-host.test.ts. */
import assert from 'node:assert/strict';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createCheckpoints, toolFile, windowsShellPath } from '../pi-package/extensions/checkpoints.ts';
import { CHECKPOINT_ENTRY, LIST_COMMAND, MAX_SNAPSHOT_BYTES, REVERT_COMMAND, REVERT_ENTRY, type CheckpointInfo, type CheckpointRecord } from '../src/shared/checkpoints.ts';
import { blobFile } from '../src/main/session-paths.ts';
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

/** The extension of one session on a stub of pi, its folder and its record. */
async function session() {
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
  const ctx = { cwd, isIdle: () => true, sessionManager: { getBranch: () => entries, getSessionId: () => 'session', getHeader: () => null }, ui: { notify: (text: string) => { answer = text; } } };
  const nonce = '0123456789abcdef0123456789abcdef';
  const ask = async (command: string, arg?: unknown) => {
    await commands.get(command)!([nonce, ...(arg ? [encodeArg(arg)] : [])].join(' '), ctx);
    return JSON.parse(answer.slice(answer.indexOf('{'))) as { ok: boolean; code?: string; checkpoints: CheckpointInfo[] };
  };
  /** Calls whose snapshots are all taken before the first one runs, as pi does with those of one message. */
  const calls = async (...runs: Array<[id: string, tool: 'write' | 'edit', change: () => Promise<unknown>]>) => {
    const events = runs.map(([toolCallId, toolName]) => ({ toolCallId, toolName, input: { path: 'a.txt' } }));
    for (const event of events) await handlers.get('tool_call')!(event, ctx);
    for (const [i, [, , change]] of runs.entries()) {
      await change();
      await handlers.get('tool_result')!(events[i], ctx);
    }
  };
  return { cwd, entries, ask, calls, start: () => handlers.get('session_start')!({}, ctx) };
}

test('a revert to a checkpoint undoes every later change of the file at once', async () => {
  const { cwd, entries, ask, calls } = await session();
  const file = path.join(cwd, 'a.txt');
  const write = (id: string, text: string) => calls([id, 'write', () => writeFile(file, text)]);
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

test('a revert asks before it erases what others wrote between two edits, and only then', async () => {
  const revertAll = async (change: (file: string, calls: Awaited<ReturnType<typeof session>>['calls']) => Promise<unknown>, before: string | null = 'zero') => {
    const { cwd, ask, calls } = await session();
    const file = path.join(cwd, 'a.txt');
    if (before !== null) await writeFile(file, before);
    await change(file, calls);
    const [first] = (await ask(LIST_COMMAND)).checkpoints;
    const { ok, code } = await ask(REVERT_COMMAND, { checkpointId: first!.id });
    return ok ? 'reverted' : code;
  };
  const to = (file: string, text: string) => () => writeFile(file, text);
  assert.equal(await revertAll(async (file, calls) => {
    await calls(['1', 'edit', to(file, '1')]);
    await writeFile(file, '1 mine');
    await calls(['2', 'edit', to(file, '2 mine')]);
  }), 'conflict', 'a line of the user under a later edit');
  assert.equal(await revertAll(async (file, calls) => {
    await calls(['1', 'write', to(file, '1')]);
    await rm(file);
    await calls(['2', 'write', to(file, '2')]);
  }), 'conflict', 'a deletion too');

  assert.equal(await revertAll(async (file, calls) => {
    await calls(['1', 'write', to(file, '1')]);
    await calls(['2', 'edit', to(file, '2')]);
    await calls(['3', 'edit', to(file, '3')]);
  }), 'reverted', 'the agent alone');
  assert.equal(await revertAll(async (file, calls) => {
    await calls(['1', 'write', to(file, '1')]);
    await calls(['2', 'edit', to(file, '2')], ['3', 'edit', to(file, '3')], ['4', 'edit', to(file, '4')]);
    await calls(['5', 'edit', to(file, '5')]);
  }), 'reverted', 'calls of one message all record the content before the first');
  assert.equal(await revertAll(async (file, calls) => {
    await calls(['1', 'write', to(file, '1')]);
    await calls(['2', 'write', to(file, '2')]);
  }, null), 'reverted', 'a file the agent made');
});

test('a write records how many lines it changed, which its call does not tell', async () => {
  const { cwd, ask, calls } = await session();
  const file = path.join(cwd, 'a.txt');
  await calls(['new', 'write', () => writeFile(file, 'a\nb\n')]);
  await calls(['over', 'write', () => writeFile(file, 'a\nB\nc\n')]);
  await calls(['edit', 'edit', () => writeFile(file, 'a\n')]);
  await calls(['binary', 'write', () => writeFile(file, Buffer.from([0, 1]))]);
  assert.deepEqual((await ask(LIST_COMMAND)).checkpoints.map((c) => c.lines), [{ added: 2, removed: 0 }, { added: 2, removed: 1 }, undefined, undefined]);
});

test('a branch takes old content from any session that stored it', async () => {
  const { cwd, entries, calls, start } = await session();
  await writeFile(path.join(cwd, 'a.txt'), 'zero');
  await calls(['1', 'write', () => writeFile(path.join(cwd, 'a.txt'), '1')]);
  const { before } = entries[0]!.data as CheckpointRecord;
  const root = path.join(cwd, 'sessions');
  await rename(path.join(root, 'session'), path.join(root, 'kept'));
  // The one deleted since is the last to have stored it.
  entries.splice(0, 1, ...['kept', 'deleted'].map((store) => ({ ...entries[0]!, data: { ...(entries[0]!.data as CheckpointRecord), store } })));
  await start();
  assert.equal(await readFile(blobFile(root, 'session', before!), 'utf8'), 'zero');
});
