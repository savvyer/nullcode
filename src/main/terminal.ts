/**
 * Opens the system terminal in a folder. Every candidate gets the folder as its cwd and, where it
 * has one, a working-directory flag too: some terminals (gnome-terminal) start in the cwd of their
 * already running server, not of the launching process.
 */
import { spawn } from 'node:child_process';

export interface TerminalCommand {
  file: string;
  args: string[];
}

/** In the order they are tried. */
export function terminalCommands(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, dir: string): TerminalCommand[] {
  if (platform === 'darwin') return [{ file: '/usr/bin/open', args: ['-a', 'Terminal', dir] }];
  if (platform === 'win32') {
    const comspec = env['ComSpec'] ?? env['COMSPEC'] ?? 'cmd.exe';
    // No folder in argv: `start` parses quotes its own way, so the cwd carries it; with no command it opens cmd.
    return [
      { file: 'wt.exe', args: ['-d', '.'] },
      { file: comspec, args: ['/c', 'start'] },
    ];
  }
  const own = env['TERMINAL']?.trim();
  return [
    ...(own ? [{ file: own, args: [] }] : []),
    { file: 'x-terminal-emulator', args: [] },
    { file: 'gnome-terminal', args: [`--working-directory=${dir}`] },
    { file: 'konsole', args: ['--workdir', dir] },
    { file: 'xfce4-terminal', args: [`--working-directory=${dir}`] },
    { file: 'kitty', args: ['--directory', dir] },
    { file: 'alacritty', args: ['--working-directory', dir] },
    { file: 'xterm', args: [] },
  ];
}

export function openTerminal(dir: string): Promise<void> {
  return launchFirst(terminalCommands(process.platform, process.env, dir), dir);
}

/** Resolves once a command has started, detached; a program that cannot start (missing, not executable) moves on to the next. */
export async function launchFirst(commands: readonly TerminalCommand[], dir: string): Promise<void> {
  const failures: string[] = [];
  for (const c of commands) {
    const error = await new Promise<Error | null>((resolve) => {
      const child = spawn(c.file, c.args, { cwd: dir, detached: true, stdio: 'ignore' });
      child.once('spawn', () => {
        child.unref();
        resolve(null);
      });
      child.once('error', resolve);
    });
    if (!error) return;
    failures.push(`${c.file}: ${(error as NodeJS.ErrnoException).code ?? error.message}`);
  }
  throw new Error(`no terminal found (${failures.join(', ')}); set TERMINAL to one`);
}
