import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { fileIntegrity, writeAsar } from '../scripts/asar.mjs';
import { FUSES, readFuseWire, setFuseWire } from '../scripts/fuses.mjs';
import { tempDir } from './helpers/temp.ts';

const dir = await tempDir('nullcode-packaging-test-');
const electron = createRequire(import.meta.url)('electron') as string;
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

test('Electron reads files and folders back from the archive', async () => {
  const src = path.join(dir, 'src');
  await mkdir(path.join(src, 'out', 'main'), { recursive: true });
  await writeFile(path.join(src, 'package.json'), '{"type":"module"}');
  await writeFile(path.join(src, 'out', 'main', 'index.js'), 'export const ünïcode = "ok";\n');
  await writeFile(path.join(src, 'empty.txt'), '');
  const archive = path.join(dir, 'app.asar');
  await writeAsar(src, archive);
  // The development binary still has RunAsNode on, and Node mode reads asar like the app does.
  const script = `const fs = require('fs'), p = require('path'), a = ${JSON.stringify(archive)};
    console.log(JSON.stringify({ list: fs.readdirSync(a).sort(), main: fs.readFileSync(p.join(a, 'out', 'main', 'index.js'), 'utf8'), empty: fs.readFileSync(p.join(a, 'empty.txt'), 'utf8') }));`;
  const output = execFileSync(electron, ['-e', script], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), { list: ['empty.txt', 'out', 'package.json'], main: 'export const ünïcode = "ok";\n', empty: '' });
});

test('the header hash covers the header string, and the archive is the same for the same input', async () => {
  const src = path.join(dir, 'same');
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, 'b.txt'), 'b');
  await writeFile(path.join(src, 'a.txt'), 'a');
  const first = await writeAsar(src, path.join(dir, 'one.asar'));
  const second = await writeAsar(src, path.join(dir, 'two.asar'));
  assert.equal(first.headerHash, second.headerHash);
  const bytes = await readFile(path.join(dir, 'one.asar'));
  assert.deepEqual(bytes, await readFile(path.join(dir, 'two.asar')));
  const headerLength = bytes.readUInt32LE(12);
  const header = bytes.subarray(16, 16 + headerLength);
  assert.equal(sha256(header), first.headerHash);
  assert.deepEqual(Object.keys(JSON.parse(header.toString()).files), ['a.txt', 'b.txt']);
});

test('file integrity has a hash per 4 MiB block and always a last block', () => {
  const block = 4 * 1024 * 1024;
  const empty = Buffer.alloc(0);
  assert.deepEqual(fileIntegrity(empty).blocks, [sha256(empty)]);
  const data = Buffer.alloc(block + 10, 7);
  const integrity = fileIntegrity(data);
  assert.equal(integrity.hash, sha256(data));
  assert.equal(integrity.blockSize, block);
  assert.deepEqual(integrity.blocks, [sha256(data.subarray(0, block)), sha256(data.subarray(block))]);
  // As @electron/asar: an exact multiple ends with the hash of an empty block.
  assert.equal(fileIntegrity(Buffer.alloc(block)).blocks.length, 2);
});

/** A fuse wire as Electron lays it out: sentinel, version 1, count, one byte per fuse. */
function wire(values: string): Buffer {
  return Buffer.concat([Buffer.from('padding'), Buffer.from('dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX'), Buffer.from([1, values.length]), Buffer.from(values), Buffer.from('tail')]);
}

test('fuses are set in place and read back by name', () => {
  const binary = wire('101100011');
  assert.equal(readFuseWire(binary).RunAsNode, true);
  setFuseWire(binary, { RunAsNode: false, OnlyLoadAppFromAsar: true, GrantFileProtocolExtraPrivileges: false });
  assert.deepEqual(readFuseWire(binary), {
    RunAsNode: false,
    EnableCookieEncryption: false,
    EnableNodeOptionsEnvironmentVariable: true,
    EnableNodeCliInspectArguments: true,
    EnableEmbeddedAsarIntegrityValidation: false,
    OnlyLoadAppFromAsar: true,
    LoadBrowserProcessSpecificV8Snapshot: false,
    GrantFileProtocolExtraPrivileges: false,
    WasmTrapHandlers: true,
  });
  assert.equal(binary.subarray(binary.length - 4).toString(), 'tail', 'nothing after the wire changes');
});

test('a fuse this Electron lacks or removed is an error, not a silent no-op', () => {
  assert.throws(() => setFuseWire(wire('1011'), { OnlyLoadAppFromAsar: true }), /no fuse OnlyLoadAppFromAsar/);
  assert.throws(() => setFuseWire(wire('r01100011'), { RunAsNode: false }), /RunAsNode was removed/);
  assert.throws(() => readFuseWire(Buffer.from('no wire here')), /no fuse sentinel/);
});

test('the installed Electron has the fuses in the order scripts/fuses.mjs names them', async () => {
  const binary = process.platform === 'darwin'
    ? path.join(path.dirname(electron), '..', 'Frameworks', 'Electron Framework.framework', 'Versions', 'A', 'Electron Framework')
    : electron;
  // Electron's defaults (build/fuses/fuses.json5): a shifted order would read differently.
  assert.deepEqual(readFuseWire(await readFile(binary)), {
    RunAsNode: true,
    EnableCookieEncryption: false,
    EnableNodeOptionsEnvironmentVariable: true,
    EnableNodeCliInspectArguments: true,
    EnableEmbeddedAsarIntegrityValidation: false,
    OnlyLoadAppFromAsar: false,
    LoadBrowserProcessSpecificV8Snapshot: false,
    GrantFileProtocolExtraPrivileges: true,
    WasmTrapHandlers: true,
  });
  assert.equal(FUSES.length, 9);
});
