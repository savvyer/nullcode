import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { BLOCK_SIZE, fileIntegrity, writeAsar } from '../scripts/asar.mjs';
import { sha256Hex as sha256 } from '../scripts/fetch-tools.mjs';
import { fuseBinary, FUSES, readFuseWire, SENTINEL, setFuseWire, WIRE_VERSION } from '../scripts/fuses.mjs';
import { brandMacBundle, machUuid } from '../scripts/mac-bundle.mjs';
import { tempDir } from './helpers/temp.ts';

const dir = await tempDir('nullcode-packaging-test-');
const electron = createRequire(import.meta.url)('electron') as string;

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
  const block = BLOCK_SIZE;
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
  return Buffer.concat([Buffer.from('padding'), SENTINEL, Buffer.from([WIRE_VERSION, values.length]), Buffer.from(values), Buffer.from('tail')]);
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
  const binary = fuseBinary(electron, process.platform);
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

/** A Mach-O file with only a header and two load commands, LC_UUID the second. */
function machO(uuid: Buffer): Buffer {
  const file = Buffer.alloc(32 + 16 + 24);
  file.writeUInt32LE(0xfeedfacf, 0);
  file.writeUInt32LE(2, 16);
  file.writeUInt32LE(0x32, 32);
  file.writeUInt32LE(16, 36);
  file.writeUInt32LE(0x1b, 48);
  file.writeUInt32LE(24, 52);
  uuid.copy(file, 56);
  return file;
}

test('a branded macOS bundle is its own program to macOS and says why it asks for access', async () => {
  const electrons = Buffer.alloc(16, 7);
  const brand = async (folder: string, id: string) => {
    const contents = path.join(dir, folder);
    await mkdir(path.join(contents, 'MacOS'), { recursive: true });
    await mkdir(path.join(contents, 'Resources'), { recursive: true });
    await writeFile(path.join(contents, 'Info.plist'), '<plist><dict>\n</dict></plist>');
    await writeFile(path.join(contents, 'MacOS', 'Electron'), machO(electrons));
    await brandMacBundle(contents, { CFBundleIdentifier: id, CFBundleExecutable: 'Electron' });
    return { uuid: machUuid(await readFile(path.join(contents, 'MacOS', 'Electron'))).toString('hex'), plist: await readFile(path.join(contents, 'Info.plist'), 'utf8') };
  };
  const app = await brand('app-contents', 'test.app');
  assert.notEqual(app.uuid, electrons.toString('hex'));
  assert.equal((await brand('update-contents', 'test.app')).uuid, app.uuid);
  assert.notEqual((await brand('dev-contents', 'test.app.dev')).uuid, app.uuid);
  for (const name of ['LocalNetwork', 'AppleEvents', 'Contacts', 'CalendarsFullAccess', 'RemindersFullAccess', 'PhotoLibrary', 'AppleMusic', 'SpeechRecognition']) {
    assert.match(app.plist, new RegExp(`<key>NS${name}UsageDescription</key>`));
  }
});

test('a file without a Mach-O UUID is an error', () => {
  assert.throws(() => machUuid(Buffer.alloc(64)), /not a thin 64-bit Mach-O/);
  const none = machO(Buffer.alloc(16));
  none.writeUInt32LE(1, 16);
  assert.throws(() => machUuid(none), /no UUID/);
});
