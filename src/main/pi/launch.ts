/** Pure: no `electron`, no filesystem access, so tests check the exact argv and environment. */
import path from 'node:path';
import { PROVIDER_KEY_VARIABLES } from '../../shared/api.ts';
import { LLAMA_KEY_ENV, LLAMA_URL_ENV } from '../../shared/llama.ts';
import { SUBAGENT_DEPTH_ENV } from '../../shared/subagents.ts';
import { SESSIONS_DIR_ENV, WORKTREES_DIR_ENV } from '../../shared/session-data.ts';
import { WEB_ENV } from '../../shared/web.ts';
import { BROWSER_ENV } from '../../shared/browser.ts';
import { MCP_ENV, type McpLaunchServer } from '../../shared/mcp.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';

export interface LaunchModel { provider: string; id: string; level: ThinkingLevel }

export interface LaunchSpec {
  /** The project folder, or the session's own empty folder when it has none (src/main/paths.ts `isNoFolder`). */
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
   * pi's built-in codemode extension: not loaded (MCP tools then go through `tool_search`), loaded
   * with its tool left for pi to activate when an MCP server connects, or declared from the start.
   */
  codemode: 'off' | 'on' | 'only';
  /** Our pi package (src/main/paths.ts), loaded with `-e` after `--no-extensions`. */
  piPackage: string;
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

export function buildPiArgs(spec: LaunchSpec): string[] {
  // Always --model: OPENCODE_API_KEY also authorizes OpenCode Zen, and pi otherwise picks a Zen
  // model. Always --session-dir: pi reads `sessionDir` from the project's .pi/settings.json before
  // trust is decided, and --no-approve does not stop that.
  const args = ['--model', `${spec.model.provider}/${spec.model.id}:${spec.model.level}`, '--session-dir', spec.sessionDir];
  if (spec.session && 'file' in spec.session) args.push('--session', spec.session.file);
  else if (spec.session) args.push('--session-id', spec.session.id);
  // --no-extensions drops discovered extensions and pi's built-ins (mcp, llama.cpp, codemode,
  // tool-search); explicit -e paths still load. llama.cpp offers nothing until llama.ts hands it a
  // server. tool_search finds the tools registered `deferred`:
  // the subagent tools and MCP tools while codemode is off. The MCP extension connects the servers
  // of Settings → MCP (pi-package/extensions/mcp.ts) and, in a trusted project, its `.pi/mcp.json`.
  args.push('--no-extensions', '-e', 'builtin:llama.cpp', '-e', 'builtin:tool-search', '-e', 'builtin:mcp');
  if (spec.codemode !== 'off') {
    // Registered inactive; it adds nothing to other tools' descriptions until pi activates it for an MCP server.
    args.push('-e', 'builtin:codemode');
    if (spec.codemode === 'only') args.push('--tools', '+codemode');
  }
  args.push('-e', spec.piPackage);
  if (spec.trust === 'approve') args.push('--approve');
  if (spec.trust === 'deny') args.push('--no-approve');
  if (spec.worktree) args.push('--append-system-prompt', worktreePrompt(spec.worktree, spec.cwd));
  return args;
}

/** The arguments of a pi without a session, which only lists llama.cpp's models (src/main/catalog/llama.ts). */
export function buildListerArgs(spec: Pick<LaunchSpec, 'sessionDir' | 'piPackage'>): string[] {
  const extension = (name: string) => path.join(spec.piPackage, 'extensions', name);
  return ['--session-dir', spec.sessionDir, '--no-session', '--no-approve', '--no-skills', '--no-context-files', '--no-extensions', '-e', 'builtin:llama.cpp', '-e', extension('runtime-env.js'), '-e', extension('llama.js')];
}

/** PATH's spelling in `env`: Windows names are case-insensitive, and its own is `Path`. */
export const pathVariable = (env: NodeJS.ProcessEnv): string => Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';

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
  /** Enabled MCP servers with their secrets (`NULLCODE_MCP`, src/shared/mcp.ts); unset without any. */
  mcp?: McpLaunchServer[];
}

/** Key variables of the providers nullcode offers: set only from the secret store, never inherited. */
const KEY_VARIABLES = new Set([...PROVIDER_KEY_VARIABLES, LLAMA_KEY_ENV, LLAMA_URL_ENV]);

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
 * the secret store; llama.cpp's address only from Settings). pi-package/extensions/runtime-env.ts removes the keys from pi's own environment once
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
  if (input.mcp && input.mcp.length > 0) env[MCP_ENV] = JSON.stringify(input.mcp);
  if (input.binDir) {
    const pathKey = pathVariable(env);
    const delimiter = input.platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
    // pi puts <agent-dir>/bin ahead of this for bash commands and looks there first for fd/rg;
    // offline pi never fills it, so the bundled tools win.
    env[pathKey] = [input.binDir, env[pathKey]].filter(Boolean).join(delimiter);
  }
  return env;
}
