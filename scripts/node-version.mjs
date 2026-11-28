#!/usr/bin/env node
/**
 * Fails when the Node version is not the same everywhere: `.nvmrc` (the one source), `engines.node`
 * in package.json, `node-version` in .github/workflows/build.yml, the Node running this script
 * and the Node inside Electron, which runs pi in the app: tests and CI must run the same Node as the app.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
/** @param {string} file */
const read = (file) => readFileSync(path.join(ROOT, file), 'utf8');

const want = read('.nvmrc').trim();
const ci = [...read('.github/workflows/build.yml').matchAll(/node-version:\s*(\S+)/g)].map((m) => m[1]);
const electronBinary = /** @type {string} */ (createRequire(import.meta.url)('electron'));
const electronNode = execFileSync(electronBinary, ['-p', 'process.versions.node'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8' }).trim();

/** @type {[string, string][]} */
const exact = [
  ['package.json engines.node', JSON.parse(read('package.json')).engines?.node ?? '(missing)'],
  ['this Node', process.versions.node],
  ["Electron's Node", electronNode],
  ...ci.map((v) => /** @type {[string, string]} */ (['build.yml node-version', v])),
];
if (ci.length === 0) exact.push(['build.yml node-version', '(missing)']);

const errors = exact.filter(([, v]) => v !== want).map(([where, v]) => `${where} is ${v}, .nvmrc is ${want}`);

if (errors.length) {
  for (const e of errors) console.error(`node-version: ${e}`);
  process.exit(1);
}
console.log(`node-version: ok ${want}`);
