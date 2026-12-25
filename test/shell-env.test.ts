import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { adoptedEnv, readShellEnv, shellArgs } from '../src/main/shell-env.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await tempDir('nullcode-shell-');
const skip = process.platform === 'win32' ? 'no login shell on Windows' : false;

/** A home of its own, so no startup file of this machine but the system's is read. */
function home(files: Record<string, string>): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(path.join(tmp, 'home-'));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return { dir, env: { HOME: dir, PATH: '/usr/bin:/bin' } };
}

for (const [shell, login, interactive, first] of [
  ['/bin/zsh', '.zprofile', '.zshrc', ''],
  // bash reads .bashrc in a login shell only when .bash_profile says so, as the usual ones do.
  ['/bin/bash', '.bash_profile', '.bashrc', '. ~/.bashrc\n'],
] as const) {
  test(`${shell}: what the startup files export arrives, whatever they print`, { skip: skip || (existsSync(shell) ? false : `no ${shell}`) }, async () => {
    const setup = 'echo "welcome = home"; printf "no newline"\nexport PATH="$HOME/tools:$PATH" MULTI="$(printf \'a=1\\nb=2\')"\nfalse\n';
    const { dir, env } = home({ [interactive]: setup, [login]: `${first}export LOGIN=yes\n` });
    const found = await readShellEnv(shell, env);
    assert.ok(found['PATH']?.split(':').includes(path.join(dir, 'tools')), found['PATH']);
    assert.equal(found['MULTI'], 'a=1\nb=2');
    assert.equal(found['LOGIN'], 'yes');
  });
}

test('an interactive startup file that starts another shell leaves what the login files set', { skip }, async () => {
  const { env } = home({ '.bash_profile': 'export LOGIN=yes\ncase $- in *i*) exec /bin/sh -c "exit 0";; esac\n' });
  assert.equal((await readShellEnv('/bin/bash', env))['LOGIN'], 'yes');
});

test('a shell that hangs, ends early or does not exist is an error; a program it left running is not', { skip }, async () => {
  const { dir, env } = home({});
  const script = (name: string, text: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${text}\n`, { mode: 0o755 });
    return file;
  };
  await assert.rejects(readShellEnv(script('hangs', 'sleep 30'), env, 200), /did not answer within 200 ms/);
  await assert.rejects(readShellEnv(script('ends', 'exit 3'), env), /ended without its environment \(3\)/);
  await assert.rejects(readShellEnv(path.join(dir, 'missing'), env), /ENOENT/);
  const started = Date.now();
  // The command is the last argument, after -i -l -c; the background program keeps stdout open.
  const found = await readShellEnv(script('leaves', 'sleep 5 &\nexport LEFT=1\neval "$4"\nexit 1'), env);
  assert.equal(found['LEFT'], '1');
  assert.ok(Date.now() - started < 4000, 'does not wait for the program left running');
});

test('the shell\'s own variables, app switches and provider keys are not taken over', () => {
  assert.deepEqual(
    adoptedEnv({ PATH: '/a', JAVA_HOME: '/j', SHLVL: '2', PWD: '/', _: '/usr/bin/env', TERM: 'dumb', DISABLE_AUTO_UPDATE: 'true', NULLCODE_DEV: '1', PI_OFFLINE: '0', ELECTRON_RUN_AS_NODE: '1', OPENCODE_API_KEY: 'k' }),
    { PATH: '/a', JAVA_HOME: '/j' },
  );
});

test('a proxy taken over leaves servers on this machine direct', () => {
  const direct = 'corp.example,localhost,127.0.0.1,::1,[::1]';
  assert.deepEqual(adoptedEnv({ https_proxy: 'http://p', NO_PROXY: 'corp.example, localhost' }), { https_proxy: 'http://p', NO_PROXY: direct, no_proxy: direct });
  assert.deepEqual(adoptedEnv({ HTTP_PROXY: 'http://p', NO_PROXY: '*' }), { HTTP_PROXY: 'http://p', NO_PROXY: '*' });
  assert.deepEqual(adoptedEnv({ NO_PROXY: 'a' }), { NO_PROXY: 'a' });
});

test('arguments per shell', () => {
  assert.deepEqual(shellArgs('/bin/zsh', true), ['-i', '-l', '-c']);
  assert.deepEqual(shellArgs('/opt/homebrew/bin/fish', false), ['-l', '-c']);
  assert.deepEqual(shellArgs('/bin/tcsh', true), ['-i', '-c']);
  assert.deepEqual(shellArgs('/usr/local/bin/pwsh', true), ['-Login', '-Command']);
});
