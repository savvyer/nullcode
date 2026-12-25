import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { adoptedEnv, readShellEnv, shellArgs } from '../src/main/shell-env.ts';

const skip = process.platform === 'win32' ? 'no login shell on Windows' : false;

/** A home of its own, so no startup file of this machine but the system's is read. */
function home(t: { after(fn: () => void): void }, files: Record<string, string>): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nullcode-shell-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(dir, name), text);
  return { dir, env: { HOME: dir, PATH: '/usr/bin:/bin' } };
}

for (const [shell, login, interactive] of [['/bin/zsh', '.zprofile', '.zshrc'], ['/bin/bash', '.bash_profile', '.bashrc']] as const) {
  test(`${shell}: what the startup files export arrives, whatever they print`, { skip: skip || (existsSync(shell) ? false : `no ${shell}`) }, async (t) => {
    const setup = 'echo "welcome = home"; printf "no newline"\nexport PATH="$HOME/tools:$PATH" MULTI="$(printf \'a=1\\nb=2\')"\nfalse\n';
    // bash reads .bashrc in a login shell only when .bash_profile says so, as the usual ones do.
    const { dir, env } = home(t, { [interactive]: setup, [login]: login === '.bash_profile' ? '. ~/.bashrc\nexport LOGIN=yes\n' : 'export LOGIN=yes\n' });
    const found = await readShellEnv(shell, env);
    assert.ok(found['PATH']?.split(':').includes(path.join(dir, 'tools')), found['PATH']);
    assert.equal(found['MULTI'], 'a=1\nb=2');
    assert.equal(found['LOGIN'], 'yes');
  });
}

test('a shell that hangs, ends early or does not exist is an error; a program it left running is not', { skip }, async (t) => {
  const { dir, env } = home(t, {});
  const script = (name: string, text: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${text}\n`);
    chmodSync(file, 0o755);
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

test('arguments per shell', () => {
  assert.deepEqual(shellArgs('/bin/zsh'), ['-i', '-l', '-c']);
  assert.deepEqual(shellArgs('/opt/homebrew/bin/fish'), ['-i', '-l', '-c']);
  assert.deepEqual(shellArgs('/bin/tcsh'), ['-i', '-c']);
  assert.deepEqual(shellArgs('/usr/local/bin/pwsh'), ['-Login', '-Command']);
});
