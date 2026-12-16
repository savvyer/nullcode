/**
 * Starts pi in a container with `docker exec`. The docker command is the child: when it ends, however
 * it ends, pi reads the end of its input and shuts down cleanly, so killing the command is enough.
 */
import type { ChildProcess } from 'node:child_process';
import type { PiChild, PiLauncher } from '../pi/host.ts';
import type { Docker } from './docker.ts';
import { AGENT_USER } from './image.ts';

/** The node of the image, whatever the agent puts first on PATH. */
const NODE = '/usr/local/bin/node';

export function piChild(child: ChildProcess): PiChild {
  const { stdin, stdout, stderr } = child;
  if (!stdin || !stdout || !stderr) throw new Error('a pi process without piped stdio');
  return {
    get pid() { return child.pid; },
    stdin, stdout, stderr,
    terminate: () => { child.kill('SIGTERM'); },
    kill: () => { child.kill('SIGKILL'); },
    onExit: (listener) => { child.once('exit', (code, signal) => listener(code, signal)); },
    onError: (listener) => { child.once('error', listener); },
  };
}

export function containerLauncher(docker: Pick<Docker, 'spawn'>): PiLauncher {
  return ({ container, cwd, env, entry, args }) => {
    if (!container) throw new Error('no container to run pi in');
    const child = docker.spawn([
      'exec', '-i', '--user', AGENT_USER, '-w', cwd, ...Object.keys(env).flatMap((name) => ['-e', name]), container,
      // `docker exec` starts with umask 0: every file would be writable by all.
      'sh', '-c', 'umask 022; exec "$@"', 'sh', NODE, entry, ...args,
    ], env);
    return piChild(child);
  };
}
