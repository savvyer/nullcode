/**
 * Opens a file in the system's text editor. Not with the program of its type (`shell.openPath`):
 * that would run a script or a program the agent wrote, on the host even for a sandboxed session.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

/** A command that has not failed by then has opened the editor: Notepad ends only when it is closed. */
const STARTED_MS = 3000;

export function editorCommand(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, file: string): { file: string; args: string[] } {
  if (platform === 'darwin') return { file: '/usr/bin/open', args: ['-t', file] };
  // By its full path: Windows would take a `notepad.exe` of the current folder first.
  if (platform === 'win32') return { file: path.win32.join(env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'notepad.exe'), args: [file] };
  // The editor would inherit stderr and be killed by a write to it after this app closed the pipe.
  return { file: '/bin/sh', args: ['-c', 'app=$(xdg-mime query default text/plain) && [ -n "$app" ] || { echo "no text editor is set for text/plain" >&2; exit 1; }; exec gtk-launch "$app" "$1" 2>/dev/null', 'sh', file] };
}

export function openInEditor(file: string): Promise<void> {
  const c = editorCommand(process.platform, process.env, file);
  return new Promise((resolve, reject) => {
    const child = spawn(c.file, c.args, { cwd: os.homedir(), detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', (text: string) => { stderr = (stderr + text).slice(0, 1000); });
    const timer = setTimeout(() => {
      child.stderr.destroy();
      child.unref();
      resolve();
    }, STARTED_MS);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `the editor ended with code ${code}`));
    });
  });
}
