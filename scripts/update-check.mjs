#!/usr/bin/env node
/**
 * Lets an installed test build update itself to a newer one from a local "GitHub release" and waits
 * until the new version has started (test/app/main.ts):
 *
 *     node scripts/package.mjs --test --as 99.0.0 --only <zip|exe|deb>
 *     node scripts/update-check.mjs --app <executable> [--as 99.0.0] [--dist dist/test]
 *
 * macOS works on a copy of the bundle in a temp folder; on Windows and Linux the app must be
 * installed, and there the check replaces it. On Linux `pkexec` has to work without a dialog.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { APP_NAME, releaseFileName } from '../src/shared/release.ts';

const TIMEOUT_MS = 180_000;
const { values } = parseArgs({ options: { app: { type: 'string' }, as: { type: 'string', default: '99.0.0' }, dist: { type: 'string', default: 'dist/test' } } });
if (!values.app) throw new Error('--app <executable> is required');
const version = values.as;
const mac = process.platform === 'darwin';
const ext = mac ? 'zip' : process.platform === 'win32' ? 'exe' : 'deb';
const name = releaseFileName(version, process.platform, process.arch, ext);
const file = path.resolve(values.dist, name);
const hash = createHash('sha256');
for await (const chunk of createReadStream(file)) hash.update(chunk);
const { size } = await stat(file);

const server = http.createServer((req, res) => {
  if (req.url === '/latest') res.end(JSON.stringify({ tag_name: `v${version}`, assets: [{ name, size, digest: `sha256:${hash.copy().digest('hex')}` }] }));
  else if (req.url === `/download/v${version}/${name}`) createReadStream(file).pipe(res);
  else res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(null)));
const base = `http://127.0.0.1:${/** @type {import('node:net').AddressInfo} */ (server.address()).port}`;

const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'nullcode-update-')));
let app = path.resolve(values.app);
if (mac) {
  execFileSync('cp', ['-Rc', path.resolve(app, '..', '..', '..'), tmp]);
  app = path.join(tmp, `${APP_NAME}.app`, 'Contents', 'MacOS', APP_NAME);
}
const folder = mac ? path.join(tmp, `${APP_NAME}.app`) : path.dirname(app);
const config = path.join(path.dirname(folder), 'nullcode-update-check.json');
const report = path.join(tmp, 'report.txt');
const text = JSON.stringify({ releases: { latestUrl: `${base}/latest`, downloads: `${base}/download` }, userData: path.join(tmp, 'userData'), to: version, report });
const linux = process.platform === 'linux';
if (linux) execFileSync('sudo', ['tee', config], { input: text, stdio: ['pipe', 'ignore', 'inherit'] });
else await writeFile(config, text);

const started = Date.now();
let ok = false;
try {
  const child = spawn(app, [], { stdio: 'inherit' });
  /** @type {number | null} */
  let code = null;
  child.on('exit', (c) => { code = c; });
  while (!ok && !code && Date.now() - started < TIMEOUT_MS) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    ok = existsSync(report) && /^ok$/m.test(await readFile(report, 'utf8'));
  }
  console.log(existsSync(report) ? await readFile(report, 'utf8') : 'the app reported nothing');
} finally {
  server.close();
  server.closeAllConnections();
  if (linux) execFileSync('sudo', ['rm', '-f', config]);
  else await rm(config, { force: true });
  // The new app may still be quitting, and its installer too.
  await new Promise((resolve) => setTimeout(resolve, 3000));
  await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 1000 }).catch(() => {});
}
console.log(`update-check: ${ok ? 'ok' : 'FAIL'} to ${version} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
process.exitCode = ok ? 0 : 1;
