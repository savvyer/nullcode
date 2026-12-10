/**
 * Smoke check of pi's launch path as the app runs it (utility process, src/main/pi/stdin-bridge.ts),
 * which the node tests replace with a plain child process. A stand-in script takes pi's place:
 * it echoes its input lines and exits at the end of input, or, as `hang`, ignores both the end
 * and SIGTERM, so only `kill()` and Electron's SIGKILL fallback end it.
 */
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { PiChild, PiLauncher } from '../../src/main/pi/host.ts';

const STAND_IN = `const mode = process.argv[2];
let buffered = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffered += chunk;
  for (let i = buffered.indexOf('\\n'); i >= 0; i = buffered.indexOf('\\n')) {
    process.stdout.write('echo ' + buffered.slice(0, i) + '\\n');
    buffered = buffered.slice(i + 1);
  }
});
// Exits once the output is written: on macOS and Windows a piped stdout is asynchronous.
process.stdin.on('end', () => {
  process.stdout.write('end\\n', () => { if (mode !== 'hang') process.exit(0); });
});
if (mode === 'hang') {
  process.on('SIGTERM', () => {});
  setInterval(() => {}, 1000);
}
`;

/** Electron 45 sends SIGKILL 2 s after SIGTERM; every other exit takes far less. */
const EXIT_TIMEOUT_MS = 5_000;

interface Run {
  child: PiChild;
  output(): string;
  exited: Promise<number | null>;
}

function launch(launcher: PiLauncher, entry: string, mode: 'echo' | 'hang'): Run {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  const child = launcher({ entry, args: [mode], env, cwd: path.dirname(entry) });
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => { text += chunk; });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.onExit((code) => resolve(code));
    child.onError(reject);
  });
  // 'exit' can come before the last stdout chunk (seen on Linux arm64): wait for both.
  const exited = Promise.all([exit, once(child.stdout, 'end')]).then(([code]) => code);
  return { child, output: () => text, exited };
}

async function within<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} within ${EXIT_TIMEOUT_MS} ms`)), EXIT_TIMEOUT_MS); });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

async function untilOutput(run: Run, text: string): Promise<void> {
  const deadline = Date.now() + EXIT_TIMEOUT_MS;
  while (!run.output().includes(text)) {
    if (Date.now() > deadline) throw new Error(`no ${JSON.stringify(text)} from the process, got ${JSON.stringify(run.output())}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** A running `hang` process, so the next step acts on a spawned one. */
async function running(launcher: PiLauncher, entry: string): Promise<Run> {
  const run = launch(launcher, entry, 'hang');
  run.child.stdin.write('up\n');
  await untilOutput(run, 'echo up\n');
  return run;
}

/**
 * @param dir A writable folder for the stand-in script.
 * @returns A one-line summary; throws at the first failed check.
 */
export async function checkLaunchLifecycle(launcher: PiLauncher, dir: string): Promise<string> {
  const entry = path.join(dir, 'pi-stand-in.mjs');
  await writeFile(entry, STAND_IN);

  // Written before 'spawn': the launcher holds the input until the process runs.
  const echo = launch(launcher, entry, 'echo');
  if (echo.child.pid !== undefined) throw new Error('the process had a pid before spawn: input before spawn went untested');
  echo.child.stdin.write('one\n');
  echo.child.stdin.write('two\n');
  echo.child.stdin.end();
  const code = await within(echo.exited, 'no exit at the end of input');
  if (echo.output() !== 'echo one\necho two\nend\n') throw new Error(`input reached the process as ${JSON.stringify(echo.output())}`);
  if (code !== 0) throw new Error(`exit code ${code} at the end of input`);

  const killed = await running(launcher, entry);
  killed.child.kill();
  await within(killed.exited, 'kill() did not end the process');

  const terminated = await running(launcher, entry);
  const terminateStart = Date.now();
  terminated.child.terminate();
  await within(terminated.exited, 'terminate() did not end a process that ignores SIGTERM');
  const terminateMs = Date.now() - terminateStart;

  // As PiHost.stop() does for a process that has not spawned yet.
  const unborn = launch(launcher, entry, 'hang');
  unborn.child.kill();
  await within(unborn.exited, 'kill() before spawn did not end the process');

  return `launch: input before spawn, exit 0 at its end, kill, terminate (${terminateMs} ms), kill before spawn`;
}
