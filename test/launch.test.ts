import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectGitBash, gitBashCandidates } from '../src/main/git-bash.ts';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildPiArgs, buildPiEnv, piRuntime, type LaunchSpec } from '../src/main/pi/launch.ts';
import { dropAttributionHeaders, literalConfigValue } from '../pi-extensions/runtime-env.ts';

const PI_DIST = path.resolve(import.meta.dirname, '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist');

const base: LaunchSpec = {
  kind: 'project',
  cwd: '/p',
  model: { provider: 'opencode-go', id: 'kimi-k3.1-pro', level: 'high' },
  session: null,
  sessionDir: '/u/sessions',
  trust: 'none',
  codemode: 'on',
  extensions: ['/app/out/pi-extensions/runtime-env.js', '/app/out/pi-extensions/checkpoints.js'],
};

test('project sessions load only codemode and our extensions', () => {
  assert.deepEqual(buildPiArgs(base), [
    '--model', 'opencode-go/kimi-k3.1-pro:high',
    '--session-dir', '/u/sessions',
    '--no-extensions',
    '-e', 'builtin:codemode',
    '-e', '/app/out/pi-extensions/runtime-env.js',
    '-e', '/app/out/pi-extensions/checkpoints.js',
  ]);
});

test('codemode is declared from the start only in the mode that hides the other tools', () => {
  const tools = (spec: LaunchSpec) => { const args = buildPiArgs(spec); return args.includes('--tools') ? args[args.indexOf('--tools') + 1] : null; };
  assert.equal(tools(base), null);
  assert.equal(tools({ ...base, codemode: 'only' }), '+codemode');
});

test('resume, fixed id, trust and codemode off', () => {
  const resumed = buildPiArgs({ ...base, session: { file: '/s/a.jsonl' }, trust: 'approve', codemode: 'off' });
  assert.deepEqual(resumed.slice(0, 6), ['--model', 'opencode-go/kimi-k3.1-pro:high', '--session-dir', '/u/sessions', '--session', '/s/a.jsonl']);
  assert.ok(!resumed.includes('builtin:codemode'));
  assert.equal(resumed.at(-1), '--approve');
  const fixed = buildPiArgs({ ...base, session: { id: '01a220c8-44c3-77b4-bf2f-af9327bb033c' }, trust: 'deny' });
  assert.deepEqual(fixed.slice(4, 6), ['--session-id', '01a220c8-44c3-77b4-bf2f-af9327bb033c']);
  assert.equal(fixed.at(-1), '--no-approve');  const routed = buildPiArgs({ ...base, model: { provider: 'openrouter', id: 'moonshotai/kimi-k2.7-code', level: 'low' } });
  assert.deepEqual(routed.slice(0, 2), ['--model', 'openrouter/moonshotai/kimi-k2.7-code:low'], 'pi matches the provider prefix and takes the effort after the last colon');
});

test('folderless chats get no tools but the web ones, no skills, context files or codemode', () => {
  const args = buildPiArgs({ ...base, kind: 'chat', trust: 'approve' });
  assert.equal(args[args.indexOf('--tools') + 1], 'web_search,web_fetch');
  for (const flag of ['--no-skills', '--no-context-files', '--no-extensions']) assert.ok(args.includes(flag), flag);
  assert.ok(!args.includes('builtin:codemode'));
  assert.ok(!args.includes('--approve'));
});

test('chats also pin the session dir', () => {
  const args = buildPiArgs({ ...base, kind: 'chat', sessionDir: '/u/sessions' });
  assert.equal(args[args.indexOf('--session-dir') + 1], '/u/sessions');
});

test('keys handed to pi as literal config values resolve to themselves', async () => {
  const { resolveConfigValue } = (await import(pathToFileURL(path.join(PI_DIST, 'core', 'resolve-config-value.js')).href)) as { resolveConfigValue: (value: string, env?: Record<string, string>) => string | undefined };
  const env = { HOME: '/should-not-appear', A: 'x' };
  for (const key of ['sk-abc123', '!rm -rf /', '$HOME', '${A}', 'a$$b!c$!', '$']) assert.equal(resolveConfigValue(literalConfigValue(key), env), key);
});

test('the headers that name pi as the client are dropped, others kept', () => {
  const headers: Record<string, string | null> = { 'HTTP-Referer': 'https://pi.dev', 'X-OpenRouter-Title': 'pi', 'X-OpenRouter-Categories': 'cli', 'X-BILLING-INVOKE-ORIGIN': 'Pi', 'x-opencode-client': 'pi', 'x-opencode-session': 's1', Authorization: 'Bearer k' };
  dropAttributionHeaders(headers);
  assert.deepEqual(headers, { 'HTTP-Referer': null, 'X-OpenRouter-Title': null, 'X-OpenRouter-Categories': null, 'X-BILLING-INVOKE-ORIGIN': null, 'x-opencode-client': null, 'x-opencode-session': 's1', Authorization: 'Bearer k' });
});

test('the child env is private, offline and has the bundled tools first on PATH', () => {
  const env = buildPiEnv({
    base: { PATH: '/usr/bin', HOME: '/h', PI_CODING_AGENT_SESSION_DIR: '/x', PI_OFFLINE: '0', NULLCODE_SMOKE: '1', ELECTRON_ENABLE_LOGGING: '1', OPENCODE_API_KEY: 'from-shell', KIMI_API_KEY: 'from-shell' },
    agentDir: '/u/pi',
    sessionsDir: '/u/sessions',
    worktreesDir: '/u/worktrees',
    binDir: '/app/bin/darwin-arm64',
    apiKeys: { OPENCODE_API_KEY: 'saved-key' },
    platform: 'darwin',
    subagentDepth: 2,
    web: true,
    browser: true,
  });
  assert.equal(env['PI_CODING_AGENT_DIR'], '/u/pi');
  assert.equal(env['PI_OFFLINE'], '1');
  assert.equal(env['PI_SKIP_VERSION_CHECK'], '1');
  assert.equal(env['PI_CODING_AGENT_SESSION_DIR'], undefined);
  assert.equal(env['NULLCODE_SMOKE'], undefined);
  assert.equal(env['ELECTRON_ENABLE_LOGGING'], undefined);
  assert.equal(env['ELECTRON_RUN_AS_NODE'], '1');
  assert.equal(env['NULLCODE_SESSIONS_DIR'], '/u/sessions');
  assert.equal(env['NULLCODE_WORKTREES_DIR'], '/u/worktrees');
  assert.equal(env['NULLCODE_SUBAGENT_DEPTH'], '2');
  assert.equal(env['NULLCODE_WEB'], '1');
  assert.equal(env['NULLCODE_BROWSER'], '1');
  assert.equal(env['OPENCODE_API_KEY'], 'saved-key');
  assert.equal(env['KIMI_API_KEY'], undefined, 'a key from the shell never reaches pi');
  assert.equal(env['PATH'], '/app/bin/darwin-arm64:/usr/bin');
  assert.equal(env['HOME'], '/h');
});

test('Windows keeps the Path spelling and uses ;', () => {
  const env = buildPiEnv({ base: { Path: 'C:\\Windows' }, agentDir: 'a', sessionsDir: 's', worktreesDir: 'w', binDir: 'C:\\app\\bin', apiKeys: {}, platform: 'win32', subagentDepth: 1, web: false });
  assert.equal(env['Path'], 'C:\\app\\bin;C:\\Windows');
  assert.equal(env['NULLCODE_BROWSER'], '0', 'off unless asked (chats, the setting off)');
  assert.equal(env['PATH'], undefined);
});

test('Git Bash detection checks standard installs and PATH, skipping the WSL launcher', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
    SystemRoot: 'C:\\Windows',
    Path: 'c:\\windows\\system32;C:\\Windows\\System32Tools;D:\\Tools\\Git\\cmd;D:\\msys\\usr\\bin',
  };
  const candidates = gitBashCandidates(env);
  assert.deepEqual(candidates, [
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe',
    // Only System32 itself is the WSL launcher's folder (any case), not a folder that starts with its name.
    'C:\\Windows\\System32Tools\\bash.exe',
    'D:\\Tools\\Git\\bin\\bash.exe',
    'D:\\Tools\\Git\\cmd\\bash.exe',
    'D:\\msys\\usr\\bin\\bash.exe',
  ]);
  assert.deepEqual(detectGitBash({ platform: 'darwin', env, exists: () => true }), { status: 'not-needed' });
  const userInstall = 'C:\\Users\\me\\AppData\\Local\\Programs\\Git\\bin\\bash.exe';
  assert.deepEqual(detectGitBash({ platform: 'win32', env, exists: (f) => f === userInstall }), { status: 'found', path: userInstall });
  const missing = detectGitBash({ platform: 'win32', env, exists: (f) => f === 'C:\\Windows\\System32\\bash.exe' });
  assert.equal(missing.status, 'missing');
  assert.equal(missing.status === 'missing' && missing.installUrl, 'https://git-scm.com/download/win');
});

test('piRuntime: the bundle helper on macOS, execPath elsewhere or without one', () => {
  const exe = '/A/nullcode.app/Contents/MacOS/nullcode';
  const helper = '/A/nullcode.app/Contents/Frameworks/nullcode Helper.app/Contents/MacOS/nullcode Helper';
  assert.equal(piRuntime(exe, 'darwin', (file) => file === helper), helper);
  assert.equal(piRuntime(exe, 'darwin', () => false), exe);
  assert.equal(piRuntime('/usr/local/bin/node', 'darwin', () => true), '/usr/local/bin/node');
  assert.equal(piRuntime('/opt/nullcode/nullcode', 'linux', () => true), '/opt/nullcode/nullcode');
});
