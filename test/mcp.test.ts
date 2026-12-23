import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { parseMcpImport } from '../src/main/mcp-import.ts';
import { McpStore } from '../src/main/mcp.ts';
import { mcpChecker, withoutSecrets } from '../src/main/pi/mcp-check.ts';
import { failedMcpServers, parseLaunchServers, parseMcpStatus, plainJson } from '../src/shared/mcp.ts';
import { messageText } from '../src/shared/pi-types.ts';
import { fakeModelsJson, startFakeOpenAI, type FakeServer } from './helpers/fake-openai.ts';
import { fakeCrypto } from './helpers/crypto.ts';
import { nodeLauncher, startHarness, type Harness } from './helpers/harness.ts';
import { tempDir } from './helpers/temp.ts';
import { until } from './helpers/until.ts';

// Registered before `tempDir`, whose removal is also an `after` hook (see test/subagents.test.ts).
after(async () => {
  await harness?.close();
  await server?.close();
});

const tmp = await tempDir('nullcode-mcp-');
let server: FakeServer;
let harness: Harness;
/** The declared tools of every request the fake server got. */
const declared: string[][] = [];

test('a pasted configuration of another client is read; unusable entries are skipped with a reason', () => {
  const { servers, warnings } = parseMcpImport(JSON.stringify({
    mcpServers: {
      fs: { command: 'npx', args: ['-y', 'srv'], env: { TOKEN: 'abc', PORT: 8080 }, alwaysAllow: ['x'] },
      docs: { type: 'http', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer t' }, disabled: true },
      old: { type: 'sse', url: 'https://example.com/sse' },
      'bad name': { command: 'x' },
      both: { command: 'x', url: 'https://example.com' },
      ftp: { url: 'ftp://example.com' },
      'my-srv': { command: 'y' },
      my_srv: { command: 'z' },
    },
  }));
  assert.deepEqual(servers.map((s) => s.name), ['fs', 'docs', 'my-srv']);
  assert.deepEqual(servers[0], { name: 'fs', enabled: true, command: 'npx', args: ['-y', 'srv'], env: { TOKEN: 'abc', PORT: '8080' }, headers: {} });
  assert.deepEqual(servers[1], { name: 'docs', enabled: false, url: 'https://example.com/mcp', env: {}, headers: { Authorization: 'Bearer t' } });
  for (const pattern of [/^fs: ignored alwaysAllow$/, /^old: skipped, the SSE transport/, /^bad name: skipped/, /^both: skipped/, /^ftp: skipped/, /^my_srv: skipped, another entry has the same name$/]) {
    assert.ok(warnings.some((w) => pattern.test(w)), `${pattern} in ${warnings.join(' | ')}`);
  }
  assert.deepEqual(parseMcpImport('{"servers":{"a":{"command":"x"}}}').servers.map((s) => s.name), ['a'], 'VS Code');
  assert.deepEqual(parseMcpImport('{"a":{"url":"http://localhost:3000/mcp"}}').servers.map((s) => s.name), ['a'], 'the map alone');
  const vscode = parseMcpImport(`{
    // comment with a "quote"
    "servers": {
      "gh": { "type": "streamableHttp", "url": "https://x.y/mcp", /* why */ "headers": { "Authorization": "Bearer \${env:TOKEN}", "X": "\${input:tok}", "Y": ",}//" }, },
      "ms": { "command": "npx", "args": ["\${workspaceFolder}"], "timeout": 60000 },
    },
  }`);
  assert.deepEqual(vscode.servers, [
    { name: 'gh', enabled: true, url: 'https://x.y/mcp', env: {}, headers: { Authorization: 'Bearer ${TOKEN}', X: '${input:tok}', Y: ',}//' } },
    { name: 'ms', enabled: true, command: 'npx', args: ['${workspaceFolder}'], env: {}, headers: {} },
  ]);
  assert.equal(vscode.warnings.length, 3);
  assert.match(vscode.warnings[0]!, /^gh: \$\{input:tok\} is passed on as written/);
  assert.match(vscode.warnings[1]!, /^ms: ignored timeout 60000/);
  assert.match(vscode.warnings[2]!, /^ms: \$\{workspaceFolder\} is passed on as written/);
  assert.equal(plainJson('{\n// c\n"a": 1,}').length, '{\n// c\n"a": 1,}'.length, 'positions stay');
  assert.throws(() => parseMcpImport('{'), /not valid JSON/);
  assert.throws(() => parseMcpImport('{"mcpServers":{"x":{"type":"sse","url":"https://e"}}}'), /SSE/);
  assert.throws(() => parseMcpImport('[]'), /mcpServers/);
  assert.throws(() => parseMcpImport('{"mcpServers":{"h":{"url":"https://e","headers":{"X":"a\\r\\nB: c"}}}}'), /skipped/);
});

test('secrets stay encrypted on disk and out of the list; pi gets them with the exposure', async () => {
  const file = path.join(tmp, 'store.json');
  const store = new McpStore(file, fakeCrypto());
  await store.load();
  let changes = 0;
  store.on('changed', () => { changes++; });
  const result = await store.import('{"mcpServers":{"fs":{"command":"npx","env":{"TOKEN":"sekret-1"}},"docs":{"url":"https://example.com/mcp","headers":{"Authorization":"Bearer sekret-2"},"description":"Docs"}}}');
  assert.deepEqual([result.added, result.replaced], [['fs', 'docs'], []]);
  const disk = await readFile(file, 'utf8');
  assert.ok(!disk.includes('sekret'), disk);
  assert.deepEqual(store.list()[0], { name: 'fs', enabled: true, command: 'npx', env: ['TOKEN'], headers: [] });
  assert.ok(!JSON.stringify(store.list()).includes('sekret'));

  const again = new McpStore(file, fakeCrypto());
  await again.load();
  assert.deepEqual(await again.launchServers(), [
    { name: 'fs', config: { exposure: 'codemode', command: 'npx', env: { TOKEN: 'sekret-1' } } },
    { name: 'docs', config: { exposure: 'codemode', url: 'https://example.com/mcp', headers: { Authorization: 'Bearer sekret-2' }, description: 'Docs' } },
  ]);
  await store.setEnabled('docs', false);
  assert.deepEqual((await store.launchServers()).map((s) => s.name), ['fs']);
  await store.import('{"mcpServers":{"my_srv":{"command":"node"}}}');
  const replaced = await store.import('{"mcpServers":{"my-srv":{"command":"node"}}}');
  assert.deepEqual([replaced.added, replaced.replaced], [[], ['my-srv']], 'pi counts my-srv and my_srv as one server');
  await assert.rejects(store.remove('nope'), /no MCP server nope/);
  assert.deepEqual((await store.remove('docs')).map((s) => s.name), ['fs', 'my-srv']);
  assert.equal(changes, 5);
  assert.deepEqual(parseLaunchServers('[{"name":"ok","config":{}},{"name":"bad name","config":{}},{"name":"x"}]').map((s) => s.name), ['ok']);
});

before(async () => {
  server = await startFakeOpenAI((req, out) => {
    declared.push(req.tools);
    const users = req.messages.filter((m) => m.role === 'user').map((m) => messageText(m.content));
    if (users[0] !== 'MCP') return out.text('ok');
    const results = req.messages.filter((m) => m.role === 'tool').length;
    if (results === 0) out.call('mcp__fx__echo_env', {});
    else if (results === 1) out.call('bash', { command: 'env' });
    else out.text('done');
  });
  harness = await startHarness({ root: tmp, modelsJson: fakeModelsJson(server.url), apiKey: () => 'test-key' });
  await harness.settings.update({ defaultModel: 'opencode-go/nc-test', defaultEffort: 'off' });
});

test('an imported stdio server connects in a session: its token reaches only the server, and a script calls its tool', async () => {
  const fixture = path.join(import.meta.dirname, 'fixtures', 'mcp-server.ts');
  await harness.mcp.import(JSON.stringify({ mcpServers: { fx: { command: process.execPath, args: [fixture], env: { FX_TOKEN: 'sekret-123' }, description: 'Test fixture' } } }));
  const project = path.join(tmp, 'project');
  await mkdir(project);
  const { sessionId } = await harness.service.create(project);
  const from = server.requests.length;
  await harness.service.prompt(sessionId, 'MCP', []);
  await until(() => server.requests.length >= from + 3 && harness.service.status(sessionId) === 'idle', 'the MCP turn');
  const reqs = server.requests.slice(from);
  const system = reqs[0]!.messages.filter((m) => m.role === 'system').map((m) => messageText(m.content)).join('\n');
  assert.match(system, /<codemode>[\s\S]*- mcp__fx[\s\S]*<\/codemode>/);
  const results = reqs.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => messageText(m.content));
  assert.match(results[0]!, /token=ok leak=no/);
  assert.ok(!results[1]!.includes('sekret-123') && !results[1]!.includes('NULLCODE_MCP'), 'the agent\'s commands see neither');
});

test('the server\'s tools are never declared, and the prompt stays as the first request had it', async () => {
  const { sessionId } = await harness.service.create(path.join(tmp, 'project'));
  const from = declared.length;
  for (const text of ['hi', 'again']) {
    const before = server.requests.length;
    await harness.service.prompt(sessionId, text, []);
    await until(() => server.requests.length > before && harness.service.status(sessionId) === 'idle', `the turn ${text}`);
  }
  assert.ok(declared.slice(from).every((t) => t.includes('codemode')), declared.slice(from).map((t) => t.join(',')).join(' | '));
  assert.ok(!declared.slice(from).some((t) => t.some((name) => name.startsWith('mcp__'))), 'the server\'s tools are not declared themselves');
  const [first, last] = [server.requests.at(-2)!, server.requests.at(-1)!].map((r) => r.messages.filter((m) => m.role === 'system').map((m) => messageText(m.content)));
  assert.match(first!.join('\n'), /<codemode>[\s\S]*- mcp__fx[\s\S]*<\/codemode>/);
  assert.deepEqual(last, first, 'no system message was added');
});

test('an import that would not fit pi\'s environment is refused, and a blank description is dropped', async () => {
  const store = new McpStore(path.join(tmp, 'big.json'), fakeCrypto());
  await store.load();
  const big = (n: number) => JSON.stringify({ mcpServers: { [`s${n}`]: { url: 'https://example.com/mcp', headers: { Authorization: `Bearer ${'x'.repeat(10_000)}` } } } });
  await store.import(big(1));
  await assert.rejects(store.import(big(2)), /at most 16384/);
  assert.deepEqual(store.list().map((s) => s.name), ['s1']);
  assert.equal(parseMcpImport('{"a":{"command":"x","description":"  "}}').servers[0]!.description, undefined);
});

test('a server\'s state is read from what pi\'s /mcp prints', () => {
  const text = 'ok: connected, 1 tools (codemode)\nweb: needs sign-in, run /mcp login web (codemode)\nbad: failed (codemode)\n    spawn /no/such ENOENT\n    more\nlast: starting (codemode)';
  assert.deepEqual(parseMcpStatus('ok', text), { state: 'connected', tools: 1 });
  assert.deepEqual(parseMcpStatus('web', text), { state: 'needs-auth' });
  assert.deepEqual(parseMcpStatus('bad', text), { state: 'failed', error: 'spawn /no/such ENOENT\nmore' });
  assert.equal(parseMcpStatus('other', text), null);
  assert.deepEqual(failedMcpServers('MCP servers need attention:\n  a-b: failed: x\n  c: needs sign-in\n  config: bad\nRun /mcp to fix.'), ['a-b', 'c']);
  assert.deepEqual(failedMcpServers('hello\n  a: failed'), []);
  assert.deepEqual(parseMcpStatus('x', 'config error: bad entry'), { state: 'failed', error: 'bad entry' });
});

test('pi tells whether a server works', async () => {
  const root = tmp;
  const { piEntry, piPackage } = harness.resources;
  const check = mcpChecker({ launch: nodeLauncher(process.execPath), piEntry, piPackage, env: { base: { PATH: process.env['PATH'] ?? '', HOME: root, USERPROFILE: root }, agentDir: harness.paths.agentDir, sessionsDir: harness.paths.sessionsDir, worktreesDir: harness.paths.worktreesDir, platform: process.platform } });
  const config = (...args: string[]) => ({ exposure: 'codemode', command: process.execPath, args });
  const [good, crashed] = await Promise.all([
    check({ name: 'good', config: config(path.join(import.meta.dirname, 'fixtures', 'mcp-server.ts')) }),
    check({ name: 'crashed', config: config('-e', 'console.error("no token"); process.exit(3)') }),
  ]);
  assert.equal(good.state, 'connected');
  assert.equal(crashed.state, 'failed');
});

test('what a server prints of its secrets does not reach the window', () => {
  const server = { name: 's', config: { env: { TOKEN: 'abc123', N: '1' }, headers: { Authorization: 'Bearer s3cret' } } };
  assert.equal(withoutSecrets('closed 1\nbad token abc123, s3cret', server), 'closed 1\nbad token •••, •••');
});
