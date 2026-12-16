/**
 * Starts pi in a container with `docker exec`. The docker command is the child: when it ends, however
 * it ends, pi reads the end of its input and shuts down cleanly, so killing the command is enough.
 */
import type { ChildProcess } from 'node:child_process';
import type { PiChild, PiLauncher } from '../pi/host.ts';
import type { Docker } from './docker.ts';
import { AGENT_USER, CONFIG_MOUNT, USER_FILES } from './image.ts';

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

/**
 * pi writes to its agent dir, and the host must not follow what an agent put there: so pi gets a
 * copy, made anew here at each start. By rename, for another pi of the container may be reading it;
 * what the user removed from the app's folder goes.
 * `docker exec` starts with umask 0: every file would be writable by all.
 */
const START = `umask 022
new=$PI_CODING_AGENT_DIR/.new.$$
mkdir -p "$new" && cp -R ${CONFIG_MOUNT}/. "$new" || exit 1
find "$PI_CODING_AGENT_DIR" -mindepth 1 -maxdepth 1 -regextype posix-extended -iregex '.*/${USER_FILES}' | while IFS= read -r old; do
  [ -f "$old" ] && [ -f "$new/\${old##*/}" ] || rm -rf "$old"
done
find "$new" -mindepth 1 -maxdepth 1 -exec mv -f -t "$PI_CODING_AGENT_DIR" {} +
rm -rf "$new"
exec "$@"`;

export function containerLauncher(docker: Pick<Docker, 'spawn'>): PiLauncher {
  return ({ container, cwd, env, entry, args }) => {
    if (!container) throw new Error('no container to run pi in');
    const child = docker.spawn([
      'exec', '-i', '--user', AGENT_USER, '-w', cwd, ...Object.keys(env).flatMap((name) => ['-e', name]), container,
      'sh', '-c', START, 'sh', NODE, entry, ...args,
    ], env);
    return piChild(child);
  };
}
