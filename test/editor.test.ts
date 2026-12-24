import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editorCommand } from '../src/main/editor.ts';

test('a file is opened by a text editor, never by the program of its type', () => {
  const mac = '/Users/a/my project/run.command';
  assert.deepEqual(editorCommand('darwin', {}, mac), { file: '/usr/bin/open', args: ['-t', mac] });
  const win = 'C:\\a b\\run.bat';
  assert.deepEqual(editorCommand('win32', { SystemRoot: 'D:\\Windows' }, win), { file: 'D:\\Windows\\System32\\notepad.exe', args: [win] });
  const linux = editorCommand('linux', {}, '/home/a/$(x).desktop');
  assert.equal(linux.args.at(-1), '/home/a/$(x).desktop', 'the name is an argument, not a part of the script');
  assert.ok(!linux.args[1]!.includes('/home'));
});
