/**
 * Starts pi in an Electron utility process: Electron's own Node, without the RunAsNode fuse that
 * running the app's executable as plain Node needs. Unsandboxed on every platform, so pi and its
 * tools act with the user's rights. On macOS it runs as the bundle's Helper, which has no Dock icon.
 *
 * A utility process dies at once with the main process (macOS and Linux) and pi gets no chance to
 * stop the commands it started; those keep running. Accepted: it happens only when the app crashes
 * or is force-quit.
 */
import { utilityProcess } from 'electron';
import { Writable } from 'node:stream';
import type { PiChild, PiLauncher } from './host.ts';

/** @param bridge The built src/main/pi/stdin-bridge.ts. */
export function utilityLauncher(bridge: string): PiLauncher {
  return (options) => {
    const child = utilityProcess.fork(bridge, [options.entry, ...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: 'pipe',
      serviceName: 'pi',
    });
    // Held until the process runs, and dropped once it is gone (a message to an exited process
    // has crashed the main process in older Electron versions).
    let queue: Array<string | null> | null = [];
    let gone = false;
    const send = (message: string | null) => {
      if (gone) return;
      if (queue) queue.push(message);
      else child.postMessage(message);
    };
    child.once('spawn', () => {
      const pending = queue ?? [];
      queue = null;
      for (const message of pending) child.postMessage(message);
    });
    child.once('exit', () => { gone = true; });
    const stdin = new Writable({
      decodeStrings: false,
      write(chunk: string | Buffer, _encoding, callback) {
        send(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
        callback();
      },
      final(callback) {
        send(null);
        callback();
      },
    });
    const { stdout, stderr } = child;
    if (!stdout || !stderr) throw new Error('utility process without piped stdout/stderr');
    return {
      get pid() { return child.pid; },
      stdin,
      stdout,
      stderr,
      // Electron 45 sends SIGKILL 2 s after SIGTERM itself; on Windows kill() is immediate.
      terminate: () => { child.kill(); },
      kill: () => {
        const { pid } = child;
        if (process.platform !== 'win32' && pid !== undefined) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already gone.
          }
        } else child.kill();
      },
      onExit: (listener) => { child.once('exit', (code) => listener(code, null)); },
      onError: (listener) => { child.once('error', (type, location) => listener(new Error(`${type} at ${location}`))); },
    } satisfies PiChild;
  };
}
