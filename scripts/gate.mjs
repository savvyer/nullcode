#!/usr/bin/env node
/**
 * The check before a push (CI runs it too). On Linux without a display, run it under `xvfb-run -a`.
 * Smoke and e2e need a test build, so out/ holds one afterwards.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const electron = /** @type {string} */ (createRequire(import.meta.url)('electron'));
const node = process.execPath;

/** @type {[string, string, string[], NodeJS.ProcessEnv?][]} */
const steps = [
  ['node versions', node, ['scripts/node-version.mjs']],
  ['test build', node, ['scripts/build.mjs', '--test']],
  ['typecheck', node, ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.json']],
  ['typecheck renderer', node, ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'src/renderer/tsconfig.json']],
  ['test', node, ['--test', 'test/**/*.test.ts']],
  ['smoke', electron, ['.'], { NULLCODE_SMOKE: '1' }],
  ['e2e', node, ['scripts/e2e.ts']],
];

for (const [name, command, args, env] of steps) {
  console.log(`\ngate: ${name}`);
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit', env: { ...process.env, ...env } });
  if (result.status !== 0) {
    console.error(`gate: ${name} failed`);
    process.exit(result.status ?? 1);
  }
}
console.log('\ngate: ok');
