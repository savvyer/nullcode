import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { before, test } from 'node:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as esbuild from 'esbuild';
import { build, bundleOptions } from '../scripts/build.mjs';
import { downloadVerified, sha256Hex } from '../scripts/fetch-tools.mjs';
import { tempDir } from './helpers/temp.ts';

const outDir = await tempDir('nullcode-build-test-');

before(async () => {
  await build({ outDir });
});

const read = (file: string) => readFile(path.join(outDir, file), 'utf8');

test('build writes the bundles, the pi extensions and the renderer static files', async () => {
  const files = (await readdir(outDir, { recursive: true })).map((f) => f.split(path.sep).join('/')).sort();
  for (const file of ['main/index.js', 'main/speech.js', 'renderer/microphone.js', 'preload/index.cjs', 'renderer/index.html', 'renderer/index.js', 'renderer/styles.css', 'pi-package/package.json', 'pi-package/extensions/checkpoints.js', 'pi-package/extensions/runtime-env.js', 'pi-package/extensions/tasks.js', 'pi-package/prompts/code-review.md']) {
    assert.ok(files.includes(file), `missing ${file}; got ${files.join(', ')}`);
  }
});

test('only a test build holds the smoke and e2e modes', async () => {
  const marks = ['NULLCODE_SMOKE', 'NULLCODE_E2E', 'runSmokeChecks', 'runE2e', 'checkLaunchLifecycle'];
  const release = await read('main/index.js');
  const tested = (await esbuild.build({ ...bundleOptions(outDir, { test: true }).main, write: false })).outputFiles?.find((f) => f.path.endsWith('.js'))?.text ?? '';
  for (const mark of marks) {
    assert.ok(!release.includes(mark), `the release main bundle contains ${mark}`);
    assert.ok(tested.includes(mark), `the test main bundle lacks ${mark}`);
  }
});

test('preload is CommonJS and requires only electron', async () => {
  const preload = await read('preload/index.cjs');
  assert.doesNotMatch(preload, /^\s*(import|export)\s/m);
  const required = [...preload.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(required)], ['electron']);
  assert.match(preload, /exposeInMainWorld\(\s*"nullcode"/);
});

test('main is ESM that imports only electron and node: builtins', async () => {
  const main = await read('main/index.js');
  const imported = [...main.matchAll(/^import\s[^'"]*["']([^"']+)["']/gm)].map((m) => m[1] ?? '');
  assert.ok(imported.includes('electron'));
  for (const name of imported) assert.ok(name === 'electron' || name.startsWith('node:'), `unexpected import ${name}`);
  assert.doesNotMatch(main, /\brequire\(/);
});

test('renderer bundle is self-contained and the page loads only local files', async () => {
  const bundle = await read('renderer/index.js');
  assert.doesNotMatch(bundle, /^\s*import\s/m, 'renderer bundle must not import at runtime');
  assert.doesNotMatch(bundle, /\brequire\(/);
  const page = await read('renderer/index.html');
  assert.match(page, /<script type="module" src="\.\/index\.js"><\/script>/);
  assert.match(page, /<link rel="stylesheet" href="\.\/styles\.css">/);
  assert.doesNotMatch(page, /https?:\/\//);
  assert.doesNotMatch(page, /<script>(?!<\/script>)/, 'no inline scripts');
});

test('pi extensions are ESM with a default export and import only node: builtins', async () => {
  for (const name of ['checkpoints', 'runtime-env']) {
    const code = await read(`pi-package/extensions/${name}.js`);
    const imported = [...code.matchAll(/^import\s[^'"]*["']([^"']+)["']/gm)].map((m) => m[1] ?? '');
    for (const spec of imported) assert.ok(spec.startsWith('node:'), `${name} imports ${spec}`);
    assert.match(code, /export\s*\{[^}]*\bas default\b|export default/);
    assert.doesNotMatch(code, /\brequire\(/);
  }
});

test('pi-ai, bundled into the renderer, has the version of pi', async () => {
  const pkg = JSON.parse(await readFile(path.join(import.meta.dirname, '..', 'package.json'), 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
  assert.equal(pkg.devDependencies['@earendil-works/pi-ai'], pkg.dependencies['@earendil-works/pi-coding-agent']);
});

test('a download is tried again after a server error, and not after a missing file', async () => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits++;
    if (req.url === '/missing') res.writeHead(404).end();
    else if (hits === 1) res.writeHead(503).end();
    else res.end('tool');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    assert.equal((await downloadVerified(`${origin}/tool`, sha256Hex(Buffer.from('tool')))).toString(), 'tool');
    assert.equal(hits, 2);
    await assert.rejects(downloadVerified(`${origin}/missing`, sha256Hex(Buffer.from('tool'))), /HTTP 404/);
    assert.equal(hits, 3);
  } finally {
    server.close();
  }
});
