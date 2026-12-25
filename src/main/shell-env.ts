/**
 * The environment of the user's login shell. An app opened from the Finder, the Dock or a desktop
 * launcher gets the system's bare one: no nvm, Homebrew, pyenv or anything else the user's shell
 * startup files set up, so neither the agent's commands nor git hooks would find those programs.
 * VS Code and Zed ask the shell the same way.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { isatty } from 'node:tty';
import { errorMessage } from '../shared/errors.ts';
import { isDroppedEnvKey } from './pi/launch.ts';

/** Generous: a slow startup file is still better than an agent without the user's programs. */
const TIMEOUT_MS = 10_000;

/** Oh My Zsh would otherwise ask about an update or start tmux, and never get to the command. */
const QUIET = { DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true', ZSH_TMUX_AUTOSTART: 'false' };

/** About the shell that was asked, not about the user's setup. */
const SHELL_OWN = new Set(['_', 'PWD', 'OLDPWD', 'SHLVL', 'TERM', ...Object.keys(QUIET)]);

export function shellArgs(shell: string, interactive: boolean): string[] {
  const name = path.posix.basename(shell);
  // csh takes -l only as its sole argument.
  if (name === 'csh' || name === 'tcsh') return interactive ? ['-i', '-c'] : ['-c'];
  if (name === 'pwsh') return ['-Login', '-Command'];
  return interactive ? ['-i', '-l', '-c'] : ['-l', '-c'];
}

/**
 * Interactive as well as login: nvm, pnpm and pyenv write their setup to `.zshrc` or `.bashrc`, which
 * a login shell alone skips. Without an answer from that, login alone: such a file may start another
 * shell or tmux in place of the one that was asked.
 */
export function readShellEnv(shell: string, env: NodeJS.ProcessEnv, timeoutMs = TIMEOUT_MS): Promise<Record<string, string>> {
  return askShell(shell, true, env, timeoutMs).catch((error: unknown) => askShell(shell, false, env, timeoutMs).catch(() => { throw error; }));
}

/** Rejects when the shell does not start, ends without an answer or takes longer than `timeoutMs`. */
function askShell(shell: string, interactive: boolean, env: NodeJS.ProcessEnv, timeoutMs: number): Promise<Record<string, string>> {
  const mark = `nullcode-${randomUUID()}`;
  const answer = new RegExp(`${mark}\n([^]*?)\\0${mark}\n`);
  // One external command in plain single quotes reads the same in every shell, fish and nushell included.
  const command = `/bin/sh -c 'echo ${mark}; /usr/bin/env -0; echo ${mark}'`;
  return new Promise((resolve, reject) => {
    // Its own session: an interactive shell would take over the terminal the app may have, or stop waiting for it.
    const child = spawn(shell, [...shellArgs(shell, interactive), command], { cwd: os.homedir(), detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...env, ...QUIET } });
    let output = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.destroy();
      child.unref();
    };
    const timer = setTimeout(() => {
      cleanup();
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        // Already gone.
      }
      reject(new Error(`${shell} did not answer within ${timeoutMs} ms`));
    }, timeoutMs);
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    // The end mark counts, not the exit: a program the startup files left running may hold stdout
    // open, and their last command may fail.
    child.stdout.setEncoding('utf8').on('data', (text: string) => {
      output += text;
      const found = answer.exec(output)?.[1];
      if (found === undefined) return;
      cleanup();
      resolve(Object.fromEntries(found.split('\0').map((entry): [string, string] => {
        const at = entry.indexOf('=');
        return [entry.slice(0, at), entry.slice(at + 1)];
      })));
    });
    child.once('close', (code, signal) => {
      cleanup();
      reject(new Error(`${shell} ended without its environment (${signal ?? code})`));
    });
  });
}

/** What of a shell's environment the app takes over; the switches and keys `buildPiEnv` drops never enter. */
export function adoptedEnv(shellEnv: Record<string, string>): Record<string, string> {
  const env = Object.fromEntries(Object.entries(shellEnv).filter(([key]) => !SHELL_OWN.has(key) && !isDroppedEnvKey(key)));
  return { ...env, ...directLoopback(env) };
}

/** pi would send requests to a model server on this machine through the user's proxy too, which cannot reach it. */
function directLoopback(env: Record<string, string>): Record<string, string> {
  if (!Object.keys(env).some((key) => /^(https?|all)_proxy$/i.test(key))) return {};
  const direct = [env['NO_PROXY'], env['no_proxy']].flatMap((list) => (list ?? '').split(',')).map((host) => host.trim()).filter(Boolean);
  // `*` turns the proxy off, but only as the whole value.
  if (direct.includes('*')) return {};
  const value = [...new Set([...direct, 'localhost', '127.0.0.1', '::1', '[::1]'])].join(',');
  return { NO_PROXY: value, no_proxy: value };
}

/**
 * Brings `process.env` up to the user's login shell and returns it; never rejects.
 * Windows gives every program the user's environment, and an app started from a terminal already has that terminal's, which may be
 * set up for the project (a virtual environment, direnv).
 */
export async function adoptShellEnv(): Promise<NodeJS.ProcessEnv> {
  if (process.platform === 'win32' || [0, 1, 2].some((fd) => isatty(fd))) return process.env;
  try {
    const shell = process.env['SHELL'] || os.userInfo().shell || '/bin/sh';
    Object.assign(process.env, adoptedEnv(await readShellEnv(shell, process.env)));
  } catch (error) {
    console.error(`nullcode: the login shell's environment is not available: ${errorMessage(error)}`);
  }
  return process.env;
}
