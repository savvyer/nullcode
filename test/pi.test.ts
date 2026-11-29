/**
 * pi as nullcode runs it: installed without the AWS SDK, started in RPC mode with a
 * temporary agent dir, offline, and without an API key.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { LineDecoder } from '../src/main/pi/jsonl.ts';
import { buildPiEnv } from '../src/main/pi/launch.ts';
import { resolvePiEntry } from '../src/main/paths.ts';
import { tempDir } from './helpers/temp.ts';

const ROOT = path.resolve(import.meta.dirname, '..');
const tmp = await tempDir('nullcode-pi-test-');

type RpcRecord = { id?: string; type: string; command?: string; success?: boolean; error?: string; data?: Record<string, unknown> };

/** Starts pi in RPC mode, sends the commands, and collects stdout records until every command has a response. */
async function rpc(commands: Array<Record<string, unknown>>): Promise<RpcRecord[]> {
  const cwd = await mkdtemp(path.join(tmp, 'cwd-'));
  const env = buildPiEnv({ base: { PATH: process.env['PATH'] ?? '', HOME: tmp }, agentDir: path.join(tmp, 'agent'), sessionsDir: path.join(tmp, 'sessions'), worktreesDir: path.join(tmp, 'worktrees'), binDir: null, apiKeys: {}, platform: process.platform, subagentDepth: 0, web: false });
  const child = spawn(process.execPath, [resolvePiEntry(), '--model', 'opencode-go/kimi-k3.1-pro', '--no-extensions'], { cwd, stdio: ['pipe', 'pipe', 'pipe'], env });
  const records: RpcRecord[] = [];
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const pending = new Set(commands.map((c) => String(c['id'])));
  const decoder = new LineDecoder();
  const done = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`pi timed out; stderr: ${stderr}`)), 20_000);
    child.stdout.on('data', (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as RpcRecord;
        records.push(record);
        if (record.type === 'response' && record.id) pending.delete(record.id);
        if (pending.size === 0) {
          clearTimeout(timer);
          resolve();
        }
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (pending.size > 0) reject(new Error(`pi exited ${code} before answering; stderr: ${stderr}`));
    });
  });
  for (const command of commands) child.stdin.write(`${JSON.stringify(command)}\n`);
  try {
    await done;
  } finally {
    child.stdin.end();
    await new Promise((resolve) => child.once('close', resolve));
  }
  return records;
}

test('the AWS Bedrock SDK is not installed', async () => {
  const store = await readdir(path.join(ROOT, 'node_modules', '.pnpm'));
  assert.deepEqual(store.filter((name) => /^@(aws-sdk|smithy)\+/.test(name)), []);
});

test('pi answers get_state in RPC mode with the opencode-go model', async () => {
  const records = await rpc([{ id: 's1', type: 'get_state' }]);
  const response = records.find((r) => r.id === 's1');
  assert.equal(response?.success, true);
  const model = response?.data?.['model'] as { provider?: string; id?: string } | undefined;
  assert.equal(model?.provider, 'opencode-go');
  assert.equal(model?.id, 'kimi-k3.1-pro');
  assert.equal(response?.data?.['isStreaming'], false);
});

test('a prompt without an API key fails with a no-key response', async () => {
  const records = await rpc([{ id: 'p1', type: 'prompt', message: 'hello' }]);
  const response = records.find((r) => r.id === 'p1');
  assert.equal(response?.command, 'prompt');
  assert.equal(response?.success, false);
  assert.match(response?.error ?? '', /^No API key found for opencode-go\./);
});
