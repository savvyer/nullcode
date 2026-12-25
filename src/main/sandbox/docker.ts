/** The user's Docker, through its command line: no socket path or API version to guess. */
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathVariable, type HostEnv } from '../pi/launch.ts';
import type { SandboxStatus } from '../../shared/sandbox.ts';

export interface CommandResult { code: number; stdout: string; stderr: string }

/** Where the installers put programs, for a PATH without them: on Windows, or when the login shell gave none (src/main/shell-env.ts). */
function extraDirs(): string[] {
  if (process.platform === 'win32') {
    const programs = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    return [path.join(programs, 'Docker', 'Docker', 'resources', 'bin'), path.join(programs, 'GitHub CLI')];
  }
  const home = os.homedir();
  return ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', `${home}/.orbstack/bin`, `${home}/.docker/bin`, `${home}/.rd/bin`, `${home}/.local/bin`, '/Applications/Docker.app/Contents/Resources/bin'];
}

/** The environment with those folders at the end of PATH: docker looks up its credential helpers there too. */
function toolEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const key = pathVariable(env);
  return { ...env, [key]: [env[key], ...extraDirs()].filter(Boolean).join(path.delimiter) };
}

/** Looked up here and not by `spawn`, which on POSIX uses the parent's PATH when the child's lacks the program. */
export function findTool(name: string, env: NodeJS.ProcessEnv): string | null {
  for (const dir of (env[pathVariable(env)] ?? '').split(path.delimiter)) {
    const file = path.join(dir, process.platform === 'win32' ? `${name}.exe` : name);
    if (dir && existsSync(file)) return file;
  }
  return null;
}

export class Docker {
  readonly #host: HostEnv;
  /** Complete after the first `run`: `spawn` and `detach`, which cannot wait, act on containers a `run` has prepared. */
  #env: NodeJS.ProcessEnv = {};

  constructor(env: HostEnv) {
    this.#host = env;
  }

  async #ready(): Promise<NodeJS.ProcessEnv> {
    this.#env = toolEnv(await this.#host);
    return this.#env;
  }

  #file(): string {
    const file = findTool('docker', this.#env);
    if (!file) throw new Error('no docker command found');
    return file;
  }

  /** Resolves for a failed command too; rejects only when docker cannot start. `raw` keeps the output's outer whitespace. */
  async run(args: string[], options: { input?: string; timeoutMs?: number; raw?: boolean } = {}): Promise<CommandResult> {
    const env = await this.#ready();
    const file = this.#file();
    return new Promise((resolve, reject) => {
      const child = execFile(file, args, { env, timeout: options.timeoutMs ?? 60_000, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number' && !error.killed) reject(error);
        else resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout: options.raw ? stdout : stdout.trim(), stderr: error?.killed ? `${stderr}\ntimed out`.trim() : stderr.trim() });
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
   * Throws for rootless Docker: there the container's user is not the user of the project's files,
   * and its "host" network is not the machine's.
   */
  async isNative(): Promise<boolean> {
    if (process.platform !== 'linux') return false;
    const info = await this.must(['info', '--format', '{{.OperatingSystem}}\n{{.SecurityOptions}}']);
    if (/\brootless\b/.test(info.slice(info.indexOf('\n')))) throw new Error('Docker runs in rootless mode, which the sandbox does not support');
    return info.split('\n')[0] !== 'Docker Desktop';
  }

  async status(): Promise<SandboxStatus['docker']> {
    if (!findTool('docker', await this.#ready())) return 'missing';
    const r = await this.run(['version', '--format', '{{.Server.Os}}'], { timeoutMs: 15_000 }).catch(() => null);
    if (!r || r.code !== 0) return 'stopped';
    return r.stdout === 'windows' ? 'windows' : 'ready';
  }

  /** The token of the user's `gh` login, or null without one. */
  async githubToken(): Promise<string | null> {
    const env = await this.#ready();
    const gh = findTool('gh', env);
    if (!gh) return null;
    return new Promise((resolve) => {
      execFile(gh, ['auth', 'token', '--hostname', 'github.com'], { env, timeout: 15_000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout.trim() || null));
    });
  }
}
