import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { launchFirst, terminalCommands } from '../src/main/terminal.ts';

test('the terminal gets the folder on every platform; Windows passes it only as the cwd', () => {
  const mac = path.posix.join('/Users', 'me', 'my project');
  assert.deepEqual(terminalCommands('darwin', {}, mac), [{ file: '/usr/bin/open', args: ['-a', 'Terminal', mac] }]);
  const win = path.win32.join('C:\\', 'Users', 'me', 'my "project"');
  const onWindows = terminalCommands('win32', { ComSpec: 'C:\\Windows\\system32\\cmd.exe' }, win);
  assert.deepEqual(onWindows.map((c) => c.file), ['wt.exe', 'C:\\Windows\\system32\\cmd.exe']);
  assert.ok(onWindows.every((c) => !c.args.some((a) => a.includes('project'))));
  const home = path.posix.join('/home', 'me', 'p');
  const linux = terminalCommands('linux', { TERMINAL: ' foot ' }, home);
  assert.deepEqual(linux[0], { file: 'foot', args: [] }, '$TERMINAL first');
  assert.ok(linux.some((c) => c.file === 'gnome-terminal' && c.args.includes(`--working-directory=${home}`)));
  assert.equal(terminalCommands('linux', {}, home)[0]?.file, 'x-terminal-emulator');
});

// Not a temp folder: the detached child may still have it as its cwd when the test ends, and Windows refuses to remove that.
const dir = import.meta.dirname;

test('a missing terminal moves on to the next one; none at all is an error', async () => {
  const missing = { file: path.join(dir, 'no-such-terminal'), args: [] };
  // node with no stdin exits at once: a harmless stand-in for a terminal that exists.
  await launchFirst([missing, { file: process.execPath, args: ['-e', ''] }], dir);
  await assert.rejects(launchFirst([missing], dir), /no terminal found/);
});
