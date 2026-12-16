#!/usr/bin/env node
/**
 * Runs the e2e scenarios (test/app/e2e.ts) in a test build: the checkout's (built here), or with
 * `--app` a packaged one (scripts/package.mjs --test); a release build has no e2e mode.
 *
 * `sandbox` runs only when named: it needs Docker (`node scripts/e2e.ts --scenario sandbox`).
 *
 * `turn` seeds the catalog cache with a model `nc-e2e` whose base URL is the fake server, so the
 * app's own catalog → models.json path points pi at it (no network).
 */
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { build } from './build.mjs';
import { isDroppedEnvKey } from '../src/main/pi/launch.ts';
import { Docker } from '../src/main/sandbox/docker.ts';
import { dataId, LABEL } from '../src/main/sandbox/service.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { startFakeOpenAI, type ScriptReply, type ScriptRequest } from '../test/helpers/fake-openai.ts';
import { makeRepo } from '../test/helpers/git.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUTPUT_TAIL = 64 * 1024;
const { values } = parseArgs({ options: { app: { type: 'string' }, scenario: { type: 'string', multiple: true } } });
const app = values.app ?? null;
const requested = values.scenario ?? [];
const scenarios = (requested.length ? requested : ['keyless', 'turn', 'real']).filter((s) => s !== 'real' || process.env['OPENCODE_API_KEY']);
if (!requested.includes('real') && !process.env['OPENCODE_API_KEY']) console.log('e2e: real OpenCode turn skipped (OPENCODE_API_KEY is not set)');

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

/** A port no program here uses now. */
function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The agent of the `sandbox` scenario: starts a server in the container and opens it in the built-in browser. */
function sandboxScript(port: number): (req: ScriptRequest, reply: ScriptReply) => void {
  const steps: Array<{ tool: string; args: Record<string, unknown>; expect: RegExp }> = [
    { tool: 'bash', args: { command: `uname -s; (setsid node -e 'require("http").createServer((q,r)=>r.end("<title>from the container</title>")).listen(${port})' >/dev/null 2>&1 &); sleep 1` }, expect: /^Linux/ },
    { tool: 'write', args: { path: 'made.txt', content: 'made in the container\n' }, expect: /made\.txt/ },
    { tool: 'browser', args: { action: 'navigate', args: { url: `http://localhost:${port}/` } }, expect: /HTTP 200[\s\S]*from the container/ },
    { tool: 'browser', args: { action: 'screenshot', args: {} }, expect: /^Screenshot of the viewport at http/ },
  ];
  return (req, reply) => {
    // A screenshot reaches the model as a user message too.
    const from = req.messages.findLastIndex((m) => m.role === 'user' && /^(SANDBOX|AGAIN)$/.test(messageText(m.content)));
    if (messageText(req.messages[from]?.content) === 'AGAIN') return reply.text('AGAIN_OK');
    const results = req.messages.slice(from).filter((m) => m.role === 'tool').map((m) => messageText(m.content));
    const step = steps[results.length];
    if (step) return reply.call(step.tool, step.args);
    const failed = steps.flatMap((s, i) => (s.expect.test(results[i] ?? '') ? [] : [`${s.tool}#${i}: ${JSON.stringify((results[i] ?? '').slice(0, 400))}`]));
    reply.text(failed.length ? `SANDBOX_FAIL ${failed.join(' | ')}` : 'SANDBOX_OK');
  };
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
  if (scenario === 'sandbox') await makeRepo(project);
  if (scenario === 'turn' || scenario === 'sandbox') {
    server = await startFakeOpenAI(scenario === 'sandbox' ? sandboxScript(await freePort()) : undefined);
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
    env['E2E_LLAMA_URL'] = server.url.replace(/\/v1$/, '');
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
  // The app ends itself after `e2eTimeoutMs`; this catches a hang before its timer runs (a system dialog).
  const killer = setTimeout(() => child.kill('SIGKILL'), scenario === 'sandbox' ? 21 * 60_000 : 240_000);
  const code = await new Promise<number | null>((resolve) => child.on('exit', (c) => resolve(c)));
  clearTimeout(killer);
  await server?.close();
  if (scenario === 'sandbox') {
    const docker = new Docker(process.env);
    const made = await docker.must(['container', 'ls', '--all', '--quiet', '--filter', `label=${LABEL.data}=${dataId(userData)}`]);
    if (made) await docker.must(['container', 'rm', '--force', ...made.split('\n')]);
  }
  const ok = code === 0 && /^e2e: ok /m.test(output);
  console.log(`e2e ${scenario}: ${ok ? 'ok' : `FAIL (exit ${code})`} in ${((Date.now() - started) / 1000).toFixed(1)} s${server ? `, ${server.requests.length} model requests` : ''}`);
  if (!ok && !/^e2e: /m.test(output)) console.log(output.slice(-4000));
  await rm(tmp, { recursive: true, force: true }).catch(() => {
    // Chromium may still hold files for a moment on Windows; the OS temp dir is cleaned later.
  });
  return ok;
}

if (!app) await build({ test: true });
let failed = 0;
for (const scenario of scenarios) if (!(await runScenario(scenario))) failed++;
process.exitCode = failed ? 1 : 0;
