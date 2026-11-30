#!/usr/bin/env node
/**
 * End-to-end run of the real app (Electron, not the mock): for each scenario of src/main/e2e.ts
 * it creates a temporary profile (`NULLCODE_USER_DATA`), a temporary project folder and HOME,
 * seeds the app settings, launches the app with `NULLCODE_E2E=<scenario>`, and checks the exit
 * code and the `e2e: ok` line.
 *
 * - `keyless`: no key in the environment.
 * - `turn`: a local fake OpenAI server (test/helpers/fake-openai.ts) and a dummy key; the catalog
 *   cache is seeded with a model `nc-e2e` whose base URL is the fake server, so the app's own
 *   catalog → models.json path points pi at it (no network).
 * - `real`: only when `OPENCODE_API_KEY` is set: one turn against OpenCode Go.
 *
 * Usage: node scripts/e2e.ts [--app <executable>] [--scenario <name>]...
 * Without --app it builds out/ and runs `electron .` from the checkout; with --app it runs a
 * packaged app (dist/…/nullcode.app/Contents/MacOS/nullcode, dist/…/nullcode, nullcode.exe).
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from './build.mjs';
import { isDroppedEnvKey } from '../src/main/pi/launch.ts';
import { startFakeOpenAI } from '../test/helpers/fake-openai.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
/** Output kept per scenario for the failure report. */
const OUTPUT_TAIL = 64 * 1024;
const { values } = parseArgs({ options: { app: { type: 'string' }, scenario: { type: 'string', multiple: true } } });
const app = values.app ?? null;
const requested = values.scenario ?? [];
const scenarios = (requested.length ? requested : ['keyless', 'turn', 'real']).filter((s) => s !== 'real' || process.env['OPENCODE_API_KEY']);
if (!requested.includes('real') && !process.env['OPENCODE_API_KEY']) console.log('e2e: real OpenCode turn skipped (OPENCODE_API_KEY is not set)');

/** Inherited environment without app flags and without keys (the scenario adds what it needs). */
function baseEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (isDroppedEnvKey(key)) continue;
    env[key] = value;
  }
  // pi reads ~/.agents/skills; the scenarios must not see the user's skills. Not on macOS:
  // safeStorage then looks for a login keychain under the new HOME and the system shows a modal
  // "create keychain" dialog that blocks the run.
  if (process.platform !== 'darwin') env['HOME'] = home;
  return env;
}

async function runScenario(scenario: string): Promise<boolean> {
  // The realpath: the app keeps picked folders in that form (the temp dir may be /var → /private/var).
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), `nullcode-e2e-${scenario}-`)));
  const userData = path.join(tmp, 'userData');
  const project = path.join(tmp, 'e2e-project');
  const home = path.join(tmp, 'home');
  await Promise.all([mkdir(userData, { recursive: true }), mkdir(project, { recursive: true }), mkdir(home, { recursive: true })]);
  await writeFile(path.join(project, 'README.md'), '# e2e project\n');
  const settings: Record<string, unknown> = { version: 1, language: 'ru' };
  const env = baseEnv(home);
  let server: Awaited<ReturnType<typeof startFakeOpenAI>> | null = null;
  if (scenario === 'turn') {
    server = await startFakeOpenAI();
    const list = JSON.parse(await readFile(path.join(ROOT, 'test', 'fixtures', 'opencode-go-models.json'), 'utf8')) as { data: Array<Record<string, unknown>> };
    const base = list.data.find((m) => m['id'] === 'glm-5.3');
    if (!base) throw new Error('fixture lacks glm-5.3');
    const model = {
      ...base,
      id: 'nc-e2e',
      name: 'nullcode e2e model',
      // Images in: the browser step gets a real screenshot back.
      modalities: { input: ['text', 'image/png', 'image/jpeg'], output: ['text'] },
      capabilities: { tools: { supported: true }, reasoning: { supported: false } },
      limit: { context: 262144, output: 32768 },
      recommended_api: 'chat-completions',
      api: { 'chat-completions': { base_url: server.url } },
    };
    await writeFile(path.join(userData, 'catalog.json'), JSON.stringify({ version: 1, fetchedAt: new Date().toISOString(), list: [model] }));
    Object.assign(settings, { defaultModel: 'nc-e2e', defaultEffort: 'off' });
    env['OPENCODE_API_KEY'] = 'e2e-key-not-real';
  }
  if (scenario === 'real') env['OPENCODE_API_KEY'] = process.env['OPENCODE_API_KEY'];
  await writeFile(path.join(userData, 'settings.json'), JSON.stringify(settings));
  Object.assign(env, { NULLCODE_E2E: scenario, NULLCODE_E2E_PROJECT: project, NULLCODE_USER_DATA: userData });

  const require = createRequire(import.meta.url);
  const command = app ?? (require('electron') as string);
  const args = app ? [] : [ROOT];
  const started = Date.now();
  const child = spawn(command, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const show = (chunk: Buffer) => {
    const text = chunk.toString();
    output = (output + text).slice(-OUTPUT_TAIL);
    for (const line of text.split('\n')) if (/^(e2e:|renderer:|nullcode:)/.test(line)) console.log(`  ${line}`);
  };
  child.stdout.on('data', show);
  child.stderr.on('data', show);
  // The app ends itself after E2E_TIMEOUT_MS; this catches a hang before its timer runs (a system dialog).
  const killer = setTimeout(() => child.kill('SIGKILL'), 240_000);
  const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
  clearTimeout(killer);
  await server?.close();
  const ok = code === 0 && /^e2e: ok /m.test(output);
  console.log(`e2e ${scenario}: ${ok ? 'ok' : `FAIL (exit ${code})`} in ${((Date.now() - started) / 1000).toFixed(1)} s${server ? `, ${server.requests.length} model requests` : ''}`);
  if (!ok && !/^e2e: /m.test(output)) console.log(output.slice(-4000));
  await rm(tmp, { recursive: true, force: true }).catch(() => {
    // Chromium may still hold files for a moment on Windows; the OS temp dir is cleaned later.
  });
  return ok;
}

if (!app) await build();
let failed = 0;
for (const scenario of scenarios) if (!(await runScenario(scenario))) failed++;
process.exitCode = failed ? 1 : 0;
