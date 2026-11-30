/**
 * Builds the argv and environment of a pi RPC process (src/main/pi/pi-rpc.md §1). Pure: no `electron`,
 * no filesystem access, so tests check the exact flags.
 */
import path from 'node:path';
import { PROVIDERS } from '../../shared/api.ts';
import { SUBAGENT_DEPTH_ENV } from '../../shared/subagents.ts';
import { SESSIONS_DIR_ENV, WORKTREES_DIR_ENV } from '../../shared/session-data.ts';
import { WEB_ENV, WEB_TOOLS } from '../../shared/web.ts';
import { BROWSER_ENV } from '../../shared/browser.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';

/** A pi model and effort. */
export interface LaunchModel { provider: string; id: string; level: ThinkingLevel }

/** What a pi process should run. */
export interface LaunchSpec {
  /** `project`: tools, skills, context files, codemode. `chat`: folderless, only the web tools. */
  kind: 'project' | 'chat';
  /** Working directory: the project folder or the chat's empty folder. */
  cwd: string;
  /** Model and effort for `--model <provider>/<id>:<level>`. */
  model: LaunchModel;
  /** Resume this file (`--session`), or start a new session with a fixed id (`--session-id`, used to restart an unsaved session), or a fresh one. */
  session: { file: string } | { id: string } | null;
  /**
   * `<userData>/sessions`, passed as `--session-dir` on every spawn, so every session of every
   * project lands flat in it, forks and clones too (pi writes them next to the current file). It
   * outranks the `sessionDir` setting that pi reads from the project's `.pi/settings.json` before
   * trust is decided.
   */
  sessionDir: string;
  /** Project `.pi/` resources: load (`approve`), ignore (`deny`), or no flag (project has no `.pi/`). */
  trust: 'approve' | 'deny' | 'none';
  /** Load pi's built-in codemode extension and tool (project sessions only). */
  codemode: boolean;
  /** Our extensions (absolute .js paths), loaded with `-e` after `--no-extensions`. */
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
 * Returns pi's arguments after the entry script.
 * @param spec What to run.
 * @returns argv for `node rpc-entry.js ...`.
 */
export function buildPiArgs(spec: LaunchSpec): string[] {
  const args = ['--model', `${spec.model.provider}/${spec.model.id}:${spec.model.level}`, '--session-dir', spec.sessionDir];
  if (spec.session && 'file' in spec.session) args.push('--session', spec.session.file);
  else if (spec.session) args.push('--session-id', spec.session.id);
  // --no-extensions drops discovered extensions and pi's built-ins (mcp, llama.cpp, codemode,
  // tool-search); explicit -e paths still load.
  args.push('--no-extensions');
  if (spec.kind === 'chat') {
    // An allowlist: no built-in tools and none of our other extensions' tools. The web tools exist
    // only while `NULLCODE_WEB` is 1; pi skips listed names that no tool has.
    args.push('--tools', WEB_TOOLS.join(','), '--no-skills', '--no-context-files');
  } else if (spec.codemode) {
    args.push('-e', 'builtin:codemode', '--tools', '+codemode');
  }
  for (const extension of spec.extensions) args.push('-e', extension);
  if (spec.kind === 'project' && spec.trust === 'approve') args.push('--approve');
  if (spec.kind === 'project' && spec.trust === 'deny') args.push('--no-approve');
  if (spec.worktree) args.push('--append-system-prompt', worktreePrompt(spec.worktree, spec.cwd));
  return args;
}

/** Inputs of the child environment. */
export interface EnvInput {
  /** The parent's environment (copied, then filtered). */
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

/** Environment variable prefixes removed from the inherited environment. */
const DROPPED_PREFIXES = ['PI_', 'NULLCODE_', 'ELECTRON_'];

/**
 * Returns the executable that runs pi in Node mode.
 *
 * On macOS it is the bundle's `<exe> Helper.app` rather than the main executable: pi sets
 * `process.title`, and on macOS libuv then checks the process in with LaunchServices, so the main
 * executable (a regular app) gets its own Dock icon per pi process. The helper's Info.plist has
 * `LSUIElement`, so it checks in as a UI element without one. Same naming in development
 * (`Electron Helper`) and packaged (`nullcode Helper`, scripts/package.mjs). Falls back to
 * `execPath` when the helper is missing (e.g. plain node in tests).
 * @param execPath `process.execPath` of the main process.
 * @param platform `process.platform`.
 * @param exists File existence check.
 * @returns Absolute path of the runtime.
 */
export function piRuntime(execPath: string, platform: NodeJS.Platform, exists: (file: string) => boolean): string {
  if (platform !== 'darwin') return execPath;
  // posix: the result is a macOS path whatever platform the code (or a test) runs on.
  const macos = path.posix.dirname(execPath);
  if (path.posix.basename(macos) !== 'MacOS') return execPath;
  const name = `${path.posix.basename(execPath)} Helper`;
  const helper = path.posix.join(path.posix.dirname(macos), 'Frameworks', `${name}.app`, 'Contents', 'MacOS', name);
  return exists(helper) ? helper : execPath;
}

/**
 * Whether an inherited variable is dropped from pi's environment (app flags and pi overrides).
 * @param key Variable name (any case).
 */
export function isDroppedEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  return KEY_VARIABLES.has(upper) || DROPPED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Returns the environment of a pi child.
 *
 * Inherited variables pass through (the agent's bash needs the user's PATH, HOME, locale), except
 * `PI_*` (would override the agent dir, session dir or offline mode), `NULLCODE_*` (app flags) and
 * `ELECTRON_*` (set below) and the providers' key variables (keys reach pi only from the secret store). `ELECTRON_RUN_AS_NODE=1` makes the Electron binary run pi as plain
 * Node. pi-extensions/runtime-env.ts removes it and the provider keys from pi's own environment
 * once pi runs, so tool subprocesses inherit neither.
 * @param input See `EnvInput`.
 * @returns The child environment.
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
  env['PI_TELEMETRY'] = '0';
  env[SESSIONS_DIR_ENV] = input.sessionsDir;
  env[WORKTREES_DIR_ENV] = input.worktreesDir;
  env[SUBAGENT_DEPTH_ENV] = String(input.subagentDepth);
  env[WEB_ENV] = input.web ? '1' : '0';
  env[BROWSER_ENV] = input.browser ? '1' : '0';
  env['ELECTRON_RUN_AS_NODE'] = '1';
  if (input.binDir) {
    // Windows env keys are case-insensitive; reuse whatever spelling the parent had ("Path").
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const delimiter = input.platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
    env[pathKey] = [input.binDir, env[pathKey]].filter(Boolean).join(delimiter);
  }
  return env;
}
