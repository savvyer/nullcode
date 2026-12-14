/**
 * pi runs the agent's `bash` tool through Git Bash on Windows; nullcode finds it from the same
 * install paths as pi (pi 1.10.0 utils/shell.js `getShellConfig`) plus the per-user install location,
 * and passes it to pi as `shellPath` in settings.json so both agree. Registry-free: only standard
 * install paths and PATH are checked; where pi asks git.exe on PATH (`git var GIT_SHELL_PATH`),
 * nullcode takes `Git\bin` next to `Git\cmd` without running git.
 */
import path from 'node:path';
import { GIT_FOR_WINDOWS_URL, type GitBashStatus } from '../shared/api.ts';
import { isPathInside } from './fs-util.ts';

/** Injected so tests use fake paths. */
export interface GitBashProbe {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  exists: (file: string) => boolean;
}

/** In priority order. */
export function gitBashCandidates(env: NodeJS.ProcessEnv): string[] {
  const win = path.win32;
  const get = (name: string) => Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
  const candidates: string[] = [];
  for (const root of [get('ProgramFiles'), get('ProgramFiles(x86)'), get('ProgramW6432')]) {
    if (root) candidates.push(win.join(root, 'Git', 'bin', 'bash.exe'));
  }
  const local = get('LOCALAPPDATA');
  if (local) candidates.push(win.join(local, 'Programs', 'Git', 'bin', 'bash.exe'));
  const systemRoot = get('SystemRoot') ?? 'C:\\Windows';
  for (const dir of (get('PATH') ?? '').split(';')) {
    if (!dir.trim()) continue;
    const file = win.join(dir.trim().replace(/^"|"$/g, ''), 'bash.exe');
    // System32\bash.exe is the WSL launcher, not Git Bash.
    if (['System32', 'Sysnative'].some((name) => isPathInside(win.join(systemRoot, name), file, 'win32'))) continue;
    // git.exe's own cmd dir has no bash.exe; Git\cmd on PATH implies Git\bin next to it.
    const parent = win.dirname(file);
    if (win.basename(parent).toLowerCase() === 'cmd' && win.basename(win.dirname(parent)).toLowerCase() === 'git') candidates.push(win.join(win.dirname(parent), 'bin', 'bash.exe'));
    candidates.push(file);
  }
  return [...new Set(candidates)];
}

export function detectGitBash(probe: GitBashProbe): GitBashStatus {
  if (probe.platform !== 'win32') return { status: 'not-needed' };
  const candidates = gitBashCandidates(probe.env);
  const found = candidates.find((file) => probe.exists(file));
  if (found) return { status: 'found', path: found };
  return { status: 'missing', installUrl: GIT_FOR_WINDOWS_URL, searched: candidates };
}
