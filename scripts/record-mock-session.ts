#!/usr/bin/env node
/**
 * Records the fixture of the renderer mock mode (src/renderer/mock/recorded-session.json):
 * runs the real pi through nullcode's session service against the local fake OpenAI server
 * (test/helpers/fake-openai.ts, `SCENARIO_DEMO`: thinking, bash, read, write, edit, Markdown
 * answer), and saves every forwarded pi event of the turn, the session entries, state, stats,
 * commands and checkpoints. Temporary paths are replaced by `/home/demo/notes` and the scenario
 * marker is removed, so the fixture reads like a real session.
 *
 * Usage: node scripts/record-mock-session.ts (no network, no key; builds into a temp dir).
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { PiEvent } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI } from '../test/helpers/fake-openai.ts';
import { startHarness, type Harness } from '../test/helpers/harness.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const OUT_FILE = path.join(ROOT, 'src', 'renderer', 'mock', 'recorded-session.json');
const PROMPT = 'Add a section about running the tests to the README.';
const MARKER = ' SCENARIO_DEMO';
const DEMO_DIR = '/home/demo/notes';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'nullcode-record-'));
const server = await startFakeOpenAI();
let harness: Harness | null = null;
try {
  // A reasoning variant of the fake model, so the fake server's reasoning_content becomes thinking blocks.
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url, { id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', reasoning: true }), apiKey: () => 'record-key-not-real' });
  const { service, index, checkpoints } = harness;
  const project = path.join(tmp, 'notes');
  await mkdir(path.join(project, 'test'), { recursive: true });
  await writeFile(path.join(project, 'README.md'), '# notes\n\nA tiny notes app.\n\n## Usage\n\n```sh\nnpm start\n```\n');
  await writeFile(path.join(project, 'package.json'), JSON.stringify({ name: 'notes', type: 'module', scripts: { start: 'node index.js', test: 'node --test' } }, null, 2) + '\n');
  await writeFile(path.join(project, 'index.js'), 'console.log("notes");\n');
  await writeFile(path.join(project, 'test', 'notes.test.js'), "import test from 'node:test';\ntest('works', () => {});\n");
  const projectReal = await realpath(project);

  const opened = await service.create(project, { model: 'opencode-go/kimi-k3.1-pro', effort: 'high' });
  const sessionId = opened.sessionId;
  const events: PiEvent[] = [];
  service.on('pi.event', ({ sessionId: id, event }) => {
    if (id === sessionId) events.push(event);
  });
  const settled = service.waitFor('pi.event', (p) => p.sessionId === sessionId && p.event.type === 'agent_settled');
  await service.prompt(sessionId, PROMPT + MARKER, []);
  await settled;
  const entries = await service.entries(sessionId);
  const state = await service.state(sessionId);
  const stats = await service.stats(sessionId);
  const commands = await service.commands(sessionId);
  const list = await checkpoints.list(sessionId);
  const contents: Record<string, unknown> = {};
  for (const cp of list) contents[cp.id] = await checkpoints.content(sessionId, cp.id);
  await index.refresh();
  const summary = index.get(sessionId);

  // System prompt records are skipped by the transcript; drop their bulky sections.
  const slim = (value: unknown) => JSON.parse(JSON.stringify(value), (key, v) => (key === 'sections' || key === 'toolsAdded' ? undefined : v));
  let json = JSON.stringify(slim({ prompt: PROMPT, sessionId, createdAt: summary?.createdAt ?? null, events, entries, state, stats, commands, checkpoints: list, contents }), null, 1);
  const sessionDirName = (cwd: string) => `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  for (const from of [projectReal, project]) json = json.split(sessionDirName(from)).join(sessionDirName(DEMO_DIR));
  for (const from of [projectReal, project, tmp]) json = json.split(from).join(from === tmp ? '/home/demo/.nullcode' : DEMO_DIR);
  json = json.split(MARKER).join('');
  await writeFile(OUT_FILE, json + '\n');
  console.log(`recorded ${events.length} events, ${entries.entries.length} entries, ${list.length} checkpoints → ${path.relative(ROOT, OUT_FILE)}`);
  if (!existsSync(path.join(projectReal, 'docs', 'testing.md'))) throw new Error('the demo turn did not write docs/testing.md');
} finally {
  await harness?.close();
  await server.close();
  await rm(tmp, { recursive: true, force: true });
}
