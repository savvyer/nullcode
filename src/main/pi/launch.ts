/** Pure: no `electron`, no filesystem access, so tests check the exact argv and environment. */
import path from 'node:path';
import { PROVIDERS } from '../../shared/api.ts';
import { SUBAGENT_DEPTH_ENV } from '../../shared/subagents.ts';
import { SESSIONS_DIR_ENV, WORKTREES_DIR_ENV } from '../../shared/session-data.ts';
import { WEB_ENV, WEB_TOOLS } from '../../shared/web.ts';
import { BROWSER_ENV } from '../../shared/browser.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';

export interface LaunchModel { provider: string; id: string; level: ThinkingLevel }

export interface LaunchSpec {
  /** `project`: tools, skills, context files, codemode. `chat`: folderless, only the web tools. */
  kind: 'project' | 'chat';
  /** The project folder or the chat's empty folder. */
  cwd: string;
  model: LaunchModel;
  /** Resume this file (`--session`), or start a new session with a fixed id (`--session-id`, used to restart an unsaved session), or a fresh one. */
  session: { file: string } | { id: string } | null;
  /**
   * `<userData>/sessions`: every session of every project lands flat in it, forks and clones too
   * (pi writes them next to the current file).
   */
  sessionDir: string;
  /** Project `.pi/` resources: load (`approve`), ignore (`deny`), or no flag (project has no `.pi/`). */
  trust: 'approve' | 'deny' | 'none';
  /**
   * pi's built-in codemode extension (project sessions only): not loaded, loaded with its tool
   * left for `load_tool` to declare (src/shared/more-tools.ts), or declared from the start.
   */
  codemode: 'off' | 'on' | 'only';
  /** Our pi package (src/main/paths.ts), loaded with `-e` after `--no-extensions` in project sessions. */
  piPackage: string;
  /** Its extensions (absolute .js paths) in load order; a chat loads those in `CHAT_EXTENSIONS`. */
  extensions: string[];
  /** The cwd lies in the session's own git worktree (src/main/worktrees.ts): the agent is told so. */
  worktree?: { root: string; branch: string; project: string };
}

/**
 * What a worktree session's agent is told (`--append-system-prompt`). pi reads an argument that
 * names an existing file as that file, so the text must never be a bare path.
 */
export function worktreePrompt(worktree: { branch: string; project: string }, cwd: string): string {
  return [
    `You work in a git worktree of your own: ${cwd}, on the branch ${worktree.branch}, made for this session so that parallel sessions do not edit the same files.`,
    `The main checkout is ${worktree.project}; another agent or the user may be working there, so do not edit files or switch branches in it.`,
    'Commit your work on your branch when a step is done. Merge it into another branch or push it only when the user asks.',
  ].join(' ');
}

/**
 * What a folderless chat loads of our pi package, in the manifest's order: the keys, the web tools,
 * titles and the system prompt. Everything else works on project files, which a chat has none of.
 */
export const CHAT_EXTENSIONS = ['runtime-env.js', 'web.js', 'titles.js', 'prompt.js'];

export function buildPiArgs(spec: LaunchSpec): string[] {
  // Always --model: OPENCODE_API_KEY also authorizes OpenCode Zen, and pi otherwise picks a Zen
  // model. Always --session-dir: pi reads `sessionDir` from the project's .pi/settings.json before
  // trust is decided, and --no-approve does not stop that.
  const args = ['--model', `${spec.model.provider}/${spec.model.id}:${spec.model.level}`, '--session-dir', spec.sessionDir];
  if (spec.session && 'file' in spec.session) args.push('--session', spec.session.file);
  else if (spec.session) args.push('--session-id', spec.session.id);
  // --no-extensions drops discovered extensions and pi's built-ins (mcp, llama.cpp, codemode,
  // tool-search); explicit -e paths still load.
  args.push('--no-extensions');
  if (spec.kind === 'chat') {
    // An allowlist: no built-in tools and none of our other extensions' tools. The web tools exist
    // only while `NULLCODE_WEB` is 1; pi skips listed names that no tool has.
    args.push('--tools', WEB_TOOLS.join(','), '--no-skills', '--no-prompt-templates', '--no-context-files');
  } else if (spec.codemode !== 'off') {
    // The extension registers its tool inactive, and adds nothing to other tools' descriptions until it is active.
    args.push('-e', 'builtin:codemode');
    if (spec.codemode === 'only') args.push('--tools', '+codemode');
  }
  // A chat loads extension files, not the package: `--no-prompt-templates` does not drop a
  // package's templates (pi 1.8.0).
  if (spec.kind === 'project') args.push('-e', spec.piPackage);
  else for (const extension of spec.extensions) if (CHAT_EXTENSIONS.includes(path.basename(extension))) args.push('-e', extension);
  if (spec.kind === 'project' && spec.trust === 'approve') args.push('--approve');
  if (spec.kind === 'project' && spec.trust === 'deny') args.push('--no-approve');
  if (spec.worktree) args.push('--append-system-prompt', worktreePrompt(spec.worktree, spec.cwd));
  return args;
}

export interface EnvInput {
  base: NodeJS.ProcessEnv;
  /** pi agent dir (`<userData>/pi`). */
  agentDir: string;
  /** `<userData>/sessions`, for the extensions' per-session data (src/shared/session-data.ts). */
  sessionsDir: string;
  /** `<userData>/worktrees`, for subagents in their own worktree (src/main/worktrees.ts). */
  worktreesDir: string;
  /** Bundled fd/rg directory, put first on PATH; null when not available. */
  binDir: string | null;
  /** Provider env vars from the secret store (e.g. `{ OPENCODE_API_KEY: '...' }`); they win over `base`. */
  apiKeys: Record<string, string>;
  /** Target platform (PATH key and separator). */
  platform: NodeJS.Platform;
  /** Subagent nesting depth for the subagents extension (src/shared/subagents.ts); 0 = no subagents. */
  subagentDepth: number;
  /** Web tools on (`NULLCODE_WEB`, src/shared/web.ts). */
  web: boolean;
  /** Browser tools on (`NULLCODE_BROWSER`, src/shared/browser.ts); project sessions only. */
  browser?: boolean;
}

/** Key variables of the providers nullcode offers: set only from the secret store, never inherited. */
const KEY_VARIABLES = new Set(PROVIDERS.map((p) => p.env));

const DROPPED_PREFIXES = ['PI_', 'NULLCODE_', 'ELECTRON_'];

export function isDroppedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return KEY_VARIABLES.has(upper) || DROPPED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Inherited variables pass through (the agent's bash needs the user's PATH, HOME, locale), except
 * `PI_*` (would override the agent dir, session dir or offline mode), `NULLCODE_*` (app flags),
 * `ELECTRON_*` (Electron's switches, e.g. `ELECTRON_RUN_AS_NODE` from a terminal, would reach the
 * Electron-based programs the agent runs) and the providers' key variables (keys reach pi only from
 * the secret store). pi-package/extensions/runtime-env.ts removes the keys from pi's own environment once
 * pi runs, so tool subprocesses do not inherit them.
 */
export function buildPiEnv(input: EnvInput): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.base)) {
    if (value === undefined || isDroppedEnvKey(key)) continue;
    env[key] = value;
  }
  Object.assign(env, input.apiKeys);
  env['PI_CODING_AGENT_DIR'] = input.agentDir;
  env['PI_OFFLINE'] = '1';
  env['PI_SKIP_VERSION_CHECK'] = '1';
  env[SESSIONS_DIR_ENV] = input.sessionsDir;
  env[WORKTREES_DIR_ENV] = input.worktreesDir;
  env[SUBAGENT_DEPTH_ENV] = String(input.subagentDepth);
  env[WEB_ENV] = input.web ? '1' : '0';
  env[BROWSER_ENV] = input.browser ? '1' : '0';
  if (input.binDir) {
    // Windows env keys are case-insensitive; reuse whatever spelling the parent had ("Path").
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const delimiter = input.platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
    // pi puts <agent-dir>/bin ahead of this for bash commands and looks there first for fd/rg;
    // offline pi never fills it, so the bundled tools win.
    env[pathKey] = [input.binDir, env[pathKey]].filter(Boolean).join(delimiter);
  }
  return env;
}
