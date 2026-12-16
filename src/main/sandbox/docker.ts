/** The user's Docker, through its command line: no socket path or API version to guess. */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SandboxStatus } from '../../shared/sandbox.ts';

export interface CommandResult { code: number; stdout: string; stderr: string }

/** Where the installers put programs that an app started from the Finder or a launcher does not have on its PATH. */
function extraDirs(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform === 'win32') return [path.win32.join(env['ProgramFiles'] ?? 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin'), path.win32.join(env['ProgramFiles'] ?? 'C:\\Program Files', 'GitHub CLI')];
  const home = os.homedir();
  return ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', `${home}/.orbstack/bin`, `${home}/.docker/bin`, `${home}/.rd/bin`, `${home}/.local/bin`, '/Applications/Docker.app/Contents/Resources/bin'];
}

/** The environment with those folders at the end of PATH: docker looks up its credential helpers there too. */
export function toolEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  const delimiter = platform === 'win32' ? ';' : ':';
  return { ...env, [key]: [env[key], ...extraDirs(platform, env)].filter(Boolean).join(delimiter) };
}

/** Looked up here and not by `spawn`, which on POSIX uses the parent's PATH when the child's lacks the program. */
export function findTool(name: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string | null {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
  for (const dir of (env[key] ?? '').split(api.delimiter)) {
    const file = api.join(dir, platform === 'win32' ? `${name}.exe` : name);
    if (dir && existsSync(file)) return file;
  }
  return null;
}

export class Docker {
  readonly #env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv) {
    this.#env = toolEnv(env);
  }

  #file(): string {
    const file = findTool('docker', this.#env);
    if (!file) throw new Error('no docker command found');
    return file;
  }

  /** Resolves for a failed command too; rejects only when docker cannot start. */
  run(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<CommandResult> {
    const file = this.#file();
    return new Promise((resolve, reject) => {
      const child = execFile(file, args, { env: this.#env, timeout: options.timeoutMs ?? 60_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number' && !error.killed) reject(error);
        else resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: stdout.trim(), stderr: error?.killed ? `${stderr}\ntimed out`.trim() : stderr.trim() });
      });
      // A command that failed early closes its input; its exit code says why.
      child.stdin?.on('error', () => {});
      child.stdin?.end(options.input ?? '');
    });
  }

  /** `run` that throws docker's own message when the command fails. */
  async must(args: string[], options: { input?: string; timeoutMs?: number } = {}): Promise<string> {
    const r = await this.run(args, options);
    if (r.code !== 0) throw new Error(r.stderr.slice(-2000) || `docker ${args[0]} failed (${r.code})`);
    return r.stdout;
  }

  /** @param env Variables for `-e NAME` arguments, so their values never stand in a command line. */
  spawn(args: string[], env: Record<string, string>): ChildProcess {
    return spawn(this.#file(), args, { env: { ...this.#env, ...env }, stdio: 'pipe', windowsHide: true });
  }

  /** Runs on after the app is gone. */
  detach(args: string[]): void {
    const child = spawn(this.#file(), args, { env: this.#env, stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  }

  /**
   * Whether containers can share this machine's network. Docker Engine on Linux runs them on the
   * machine itself; Docker Desktop and the engines of macOS and Windows run them in a virtual one.
   */
  async isNative(): Promise<boolean> {
    return process.platform === 'linux' && (await this.must(['info', '--format', '{{.OperatingSystem}}'])) !== 'Docker Desktop';
  }

  async status(): Promise<SandboxStatus['docker']> {
    if (!findTool('docker', this.#env)) return 'missing';
    const r = await this.run(['version', '--format', '{{.Server.Os}}'], { timeoutMs: 15_000 }).catch(() => null);
    if (!r || r.code !== 0) return 'stopped';
    return r.stdout === 'windows' ? 'windows' : 'ready';
  }
}

/** The token of the user's `gh` login, or null without one. */
export function githubToken(env: NodeJS.ProcessEnv): Promise<string | null> {
  const full = toolEnv(env);
  const gh = findTool('gh', full);
  if (!gh) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(gh, ['auth', 'token', '--hostname', 'github.com'], { env: full, timeout: 15_000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
  });
}
