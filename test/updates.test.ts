import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { LATEST_RELEASE_PAGE } from '../src/shared/api.ts';
import { AppFailure } from '../src/shared/errors.ts';
import type { FetchLike } from '../src/main/http.ts';
import { updateInstaller, type InstallerHost } from '../src/main/update-installer.ts';
import { checkForUpdate, compareVersions, downloadUpdate, GITHUB_RELEASES, UpdateService, type UpdateInstaller } from '../src/main/updates.ts';
import { sha256Hex } from '../scripts/fetch-tools.mjs';
import { TARGETS } from '../scripts/package.mjs';
import { RELEASE_EXTS, releaseFileName } from '../src/shared/release.ts';
import { tempDir } from './helpers/temp.ts';

const DATA = 'the new version';
const SHA = sha256Hex(Buffer.from(DATA));
const filesOf = (version: string) => TARGETS.flatMap((target) => {
  const [platform = '', arch = ''] = target.split('-');
  return (RELEASE_EXTS[platform] ?? []).map((ext) => releaseFileName(version, platform, arch, ext));
});
const release = (tag: string) => ({ tag_name: tag, published_at: '2026-12-01T10:00:00Z', assets: [...filesOf(tag.slice(1)), 'SHA256SUMS'].map((name) => ({ name, size: DATA.length, digest: `sha256:${SHA}` })) });

function fake(body: unknown, status = 200): { fetch: FetchLike; calls: Array<{ url: string; init: RequestInit }> } {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push({ url, init });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
    },
  };
}

const failsWithNetwork = (e: unknown) => e instanceof AppFailure && e.error.code === 'network';

test('versions compare numerically; anything but major.minor.patch is not comparable', () => {
  assert.ok(compareVersions('0.10.0', '0.9.9')! > 0);
  assert.ok(compareVersions('1.0.0', '1.0.1')! < 0);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  for (const bad of ['0.2', '0.2.0-rc.1', 'v0.2.0', '', '0.2.0 ']) assert.equal(compareVersions(bad, '0.2.0'), null, bad);
});

const base = { source: GITHUB_RELEASES, currentVersion: '0.3.0', platform: 'darwin', arch: 'arm64', installs: 'zip' };

test('a newer release is reported with this platform\'s files from the packager; one GET without credentials', async () => {
  const f = fake(release('v0.4.0'));
  const linux = await checkForUpdate({ ...base, fetch: f.fetch, platform: 'linux', installs: null });
  assert.deepEqual(linux, { release: { latest: '0.4.0', newer: true, publishedAt: '2026-12-01T10:00:00Z', assets: ['nullcode-0.4.0-linux-arm64.deb', 'nullcode-0.4.0-linux-arm64.rpm', 'nullcode-0.4.0-linux-arm64.tar.gz'], installable: false }, file: null });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.url, GITHUB_RELEASES.latestUrl);
  assert.equal(f.calls[0]!.init.method, 'GET');
  assert.equal(f.calls[0]!.init.credentials, 'omit');
  assert.equal(f.calls[0]!.init.redirect, 'error');
  const at = async (platform: string, arch: string, installs: string) => {
    const r = await checkForUpdate({ ...base, fetch: f.fetch, platform, arch, installs });
    return [r.release.assets, r.release.installable, r.file?.name];
  };
  assert.deepEqual(await at('darwin', 'arm64', 'zip'), [['nullcode-0.4.0-mac-arm64.dmg'], true, 'nullcode-0.4.0-mac-arm64.zip']);
  assert.deepEqual(await at('win32', 'x64', 'exe'), [['nullcode-0.4.0-win-x64.exe'], true, 'nullcode-0.4.0-win-x64.exe']);
  assert.deepEqual(await at('darwin', 'x64', 'zip'), [[], false, undefined], 'a target the release has no file for');
});

test('the app installs only a newer file with a SHA-256, from this repository\'s releases', async () => {
  const good = await checkForUpdate({ ...base, fetch: fake(release('v0.4.0')).fetch });
  assert.deepEqual(good.file, { version: '0.4.0', name: 'nullcode-0.4.0-mac-arm64.zip', url: 'https://github.com/savvyer/nullcode/releases/download/v0.4.0/nullcode-0.4.0-mac-arm64.zip', sha256: SHA, size: DATA.length });
  for (const [tag, patch] of [['v0.3.0', {}], ['v0.2.0', {}], ['v0.4.0', { digest: null }], ['v0.4.0', { digest: 'sha256:12' }], ['v0.4.0', { size: 0 }], ['v0.4.0', { size: 2 ** 40 }]] as const) {
    const body = release(tag);
    const r = await checkForUpdate({ ...base, fetch: fake({ ...body, assets: body.assets.map((x) => ({ ...x, ...patch })) }).fetch });
    assert.deepEqual([r.file, r.release.installable, r.release.newer], [null, false, tag === 'v0.4.0'], `${tag} ${JSON.stringify(patch)}`);
  }
  const bare = await checkForUpdate({ ...base, fetch: fake({ tag_name: 'v0.4.0' }).fetch });
  assert.deepEqual(bare.release, { latest: '0.4.0', newer: true, publishedAt: null, assets: [], installable: false });
});

test('HTTP errors, broken JSON, odd tags and fetch failures are network failures', async () => {
  await assert.rejects(checkForUpdate({ ...base, fetch: fake({ message: 'Not Found' }, 404).fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: fake('<html>').fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: async () => new Response('{}', { headers: { 'content-length': String(3 * 1024 * 1024) } }) }), failsWithNetwork, 'over the size limit');
  await assert.rejects(checkForUpdate({ ...base, fetch: fake({ name: 'x' }).fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: fake({ tag_name: 'nightly' }).fetch }), failsWithNetwork);
  await assert.rejects(checkForUpdate({ ...base, fetch: async () => { throw new TypeError('net::ERR_INTERNET_DISCONNECTED'); } }), failsWithNetwork);
});

const file = { version: '0.4.0', name: 'update.zip', url: 'https://example.com/update.zip', sha256: SHA, size: DATA.length };
const quiet = { signal: new AbortController().signal, onProgress: () => {} };

test('a download is kept only when size and SHA-256 match, and replaces the last one', async () => {
  const dir = path.join(await tempDir('nullcode-updates-test-'), 'updates');
  await mkdir(dir);
  await writeFile(path.join(dir, 'old.zip'), 'old');
  const seen: number[] = [];
  const saved = await downloadUpdate(fake(DATA).fetch, file, dir, { ...quiet, onProgress: (n) => seen.push(n) });
  assert.equal(saved, path.join(dir, 'update.zip'));
  assert.equal(await readFile(saved, 'utf8'), DATA);
  assert.deepEqual(await readdir(dir), ['update.zip']);
  assert.equal(seen.at(-1), DATA.length);
  for (const [body, status, message] of [['x'.repeat(DATA.length), 200, /SHA-256/], [DATA.slice(1), 200, /expected/], [`${DATA}more`, 200, /got more/], [DATA, 404, /HTTP 404/]] as const) {
    await assert.rejects(downloadUpdate(fake(body, status).fetch, file, dir, quiet), (e: unknown) => failsWithNetwork(e) && message.test((e as Error).message));
    assert.deepEqual(await readdir(dir), [], String(message));
  }
});

/** Sends one byte, then nothing until aborted. */
const stuck: FetchLike = async (_url, init) => new Response(new ReadableStream({
  start(c) {
    c.enqueue(new Uint8Array(1));
    init.signal!.addEventListener('abort', () => c.error(init.signal!.reason));
  },
}));

test('a stalled download fails, a cancelled one is cancelled', async () => {
  const dir = await tempDir('nullcode-updates-test-');
  await assert.rejects(downloadUpdate(stuck, file, dir, { ...quiet, stallMs: 50 }), (e: unknown) => failsWithNetwork(e) && /no data/.test((e as Error).message));
  const control = new AbortController();
  await assert.rejects(downloadUpdate(stuck, file, dir, { signal: control.signal, onProgress: () => control.abort() }), (e: unknown) => e instanceof AppFailure && e.error.code === 'cancelled');
});

test('the service checks, then downloads and installs in one go; a failure leaves the step it can be tried again from', async () => {
  const installed: string[] = [];
  const dir = path.join(await tempDir('nullcode-updates-test-'), 'updates');
  let refuse = true;
  const installer: UpdateInstaller = { ext: 'zip', install: async (f) => { if (refuse) throw new Error('refused'); installed.push(path.basename(f)); } };
  let data = 'broken';
  const fetch: FetchLike = async (url) => new Response(url === GITHUB_RELEASES.latestUrl ? JSON.stringify(release('v0.4.0')) : data);
  const s = new UpdateService({ fetch, source: GITHUB_RELEASES, currentVersion: '0.3.0', platform: 'darwin', arch: 'arm64', dir, installer: async () => installer });
  const steps: string[] = [];
  s.on('state', (state) => { if (steps.at(-1) !== state.step) steps.push(state.step); });
  const at = () => [s.state.step, s.state.failed?.during ?? null];
  await s.install();
  assert.deepEqual(steps, [], 'nothing to download or install yet');
  await s.check();
  await s.install();
  assert.deepEqual(at(), ['idle', 'download']);
  data = DATA;
  await s.install();
  assert.deepEqual(at(), ['idle', 'install']);
  data = 'not downloaded again';
  await s.install();
  assert.deepEqual(at(), ['idle', 'install']);
  await rm(dir, { recursive: true });
  data = DATA;
  refuse = false;
  await s.install();
  assert.deepEqual(at(), ['installing', null]);
  assert.deepEqual(steps, ['checking', 'idle', 'downloading', 'idle', 'downloading', 'installing', 'idle', 'installing', 'idle', 'downloading', 'installing']);
  assert.deepEqual(installed, ['nullcode-0.4.0-mac-arm64.zip']);
});

/** A machine with these files, where these programs answer with these exit codes (others: 1). */
function machine(files: string[], codes: Record<string, number> = {}, output = 'why') {
  const ran: string[] = [];
  const quit: string[] = [];
  const q: InstallerHost = {
    exists: (f) => files.includes(f),
    run: async (command, args) => {
      ran.push([command, ...args].join(' '));
      return { code: codes[command] ?? 1, output };
    },
    quitAndRun: (command, args) => quit.push([command, ...args].join(' ')),
    squirrel: () => Promise.reject(new Error('squirrel')),
  };
  return { q, ran, quit };
}

test('macOS updates only an app signed with a certificate', async () => {
  const exe = '/Applications/nullcode.app/Contents/MacOS/nullcode';
  const at = (code: number, output: string) => updateInstaller('darwin', exe, machine([], { '/usr/bin/codesign': code }, output).q);
  assert.equal((await at(0, 'designated => identifier "io.github.savvyer.nullcode" and certificate leaf = H"8be1"'))?.ext, 'zip');
  assert.equal(await at(0, '# designated => cdhash H"0e6d"'), null);
  assert.equal(await at(1, 'code object is not signed at all'), null);
});

test('Windows updates an installed copy with its installer and leaves an unpacked one alone', async () => {
  const exe = 'C:\\Users\\me\\AppData\\Local\\Programs\\nullcode\\nullcode.exe';
  const m = machine(['C:\\Users\\me\\AppData\\Local\\Programs\\nullcode\\unins000.exe']);
  const i = await updateInstaller('win32', exe, m.q);
  await i!.install('C:\\u\\n.exe', file);
  assert.equal(i!.ext, 'exe');
  assert.match(m.quit[0]!, /^C:\\u\\n\.exe \/SILENT .*\/NOCLOSEAPPLICATIONS \/relaunch=1$/);
  assert.equal(await updateInstaller('win32', 'D:\\nullcode\\nullcode.exe', m.q), null);
});

test('Linux updates through the package manager that owns the app, and restarts only after success', async () => {
  const app = '/opt/nullcode/nullcode';
  const deb = ['/usr/bin/pkexec', '/usr/bin/dpkg-query', '/usr/bin/apt-get'];
  const rpm = ['/usr/bin/pkexec', '/usr/bin/rpm'];
  const cases = [
    [deb, '/usr/bin/dpkg-query', 'deb', ['/usr/bin/apt-get', 'install', '-y']],
    [[...rpm, '/usr/bin/dnf'], '/usr/bin/rpm', 'rpm', ['/usr/bin/dnf', 'install', '-y']],
    [[...rpm, '/usr/bin/zypper'], '/usr/bin/rpm', 'rpm', ['/usr/bin/zypper', '--non-interactive', 'install', '--allow-unsigned-rpm']],
  ] as const;
  for (const [files, owner, ext, command] of cases) {
    const m = machine([...files], { [owner]: 0, pkexec: 0 });
    const i = await updateInstaller('linux', app, m.q);
    assert.equal(i?.ext, ext);
    await i!.install('/u/f', file);
    assert.ok(m.ran.at(-1)!.startsWith('pkexec /bin/sh -c '));
    assert.ok(m.ran.at(-1)!.endsWith(` sh /u/f ${SHA} ${command.join(' ')}`));
    assert.equal(m.quit.length, 1);
    for (const [code, expected] of [[126, 'cancelled'], [100, undefined]] as const) {
      const bad = machine([...files], { [owner]: 0, pkexec: code });
      const j = await updateInstaller('linux', app, bad.q);
      await assert.rejects(j!.install('/u/f', file), (e: unknown) => (e instanceof AppFailure ? e.error.code : undefined) === expected);
      assert.deepEqual(bad.quit, []);
    }
  }
  assert.equal(await updateInstaller('linux', '/home/me/nullcode/nullcode', machine(deb, { '/usr/bin/dpkg-query': 0 }).q), null, 'the .tar.gz');
  assert.equal(await updateInstaller('linux', app, machine(deb).q), null, 'no package owns it');
  assert.equal(await updateInstaller('linux', app, machine(deb.slice(1), { '/usr/bin/dpkg-query': 0 }).q), null, 'no pkexec');
});

test('root installs its own copy of the package, and only the one that was downloaded', { skip: process.platform !== 'linux' && 'needs sha256sum' }, async () => {
  const dir = await tempDir('nullcode-updates-test-');
  const pkg = path.join(dir, 'n 1.deb');
  const log = path.join(dir, 'log');
  const manager = path.join(dir, 'manager');
  await writeFile(pkg, DATA);
  await writeFile(manager, `#!/bin/sh\necho "$1 $(cat "$2")" >> '${log}'\necho output\nexit $(cat '${dir}/code')\n`);
  await chmod(manager, 0o755);
  // pkexec's arguments, run without it and with this manager instead of apt-get.
  let args: string[] = [];
  const m = machine(['/usr/bin/pkexec', '/usr/bin/dpkg-query', '/usr/bin/apt-get'], { '/usr/bin/dpkg-query': 0, pkexec: 0 });
  const i = await updateInstaller('linux', '/opt/nullcode/nullcode', { ...m.q, run: async (command, a) => { args = a; return m.q.run(command, a); } });
  await i!.install(pkg, file);
  const [shell = '', ...rest] = args.slice(0, args.indexOf('/usr/bin/apt-get'));
  const run = () => new Promise<[number, string]>((resolve) => { execFile(shell, [...rest, manager, 'install'], (error, out, err) => resolve([Number(error?.code ?? 0), out + err])); });
  await writeFile(path.join(dir, 'code'), '0');
  assert.deepEqual(await run(), [0, '']);
  await writeFile(path.join(dir, 'code'), '100');
  assert.deepEqual(await run(), [100, 'output\n']);
  assert.equal(await readFile(log, 'utf8'), `install ${DATA}\n`.repeat(2));
  await writeFile(pkg, 'swapped');
  assert.deepEqual(await run(), [1, 'the package changed after its download\n']);
  assert.equal(await readFile(log, 'utf8'), `install ${DATA}\n`.repeat(2));
});

test('the latest release page is a GitHub releases URL', () => {
  assert.match(LATEST_RELEASE_PAGE, /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/latest$/);
});
