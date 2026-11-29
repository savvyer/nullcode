/**
 * Builds the argv and environment of a pi RPC process (src/main/pi/pi-rpc.md §1). Pure: no `electron`,
 * no filesystem access, so tests check the exact flags.
 */
import path from 'node:path';
import { PROVIDERS } from '../../shared/api.ts';
import { CHECKPOINT_DIR_ENV } from '../../shared/checkpoints.ts';
import { SUBAGENT_DEPTH_ENV } from '../../shared/subagents.ts';
import { TASKS_DIR_ENV } from '../../shared/tasks.ts';
import type { ThinkingLevel } from '../../shared/pi-types.ts';

/** A pi model and effort. */
export interface LaunchModel { provider: string; id: string; level: ThinkingLevel }

/** What a pi process should run. */
export interface LaunchSpec {
  /** `project`: tools, skills, context files, codemode. `chat`: folderless, no tools. */
  kind: 'project' | 'chat';
  /** Working directory: the project folder or the chat's empty folder. */
  cwd: string;
  /** Model and effort for `--model <provider>/<id>:<level>`. */
  model: LaunchModel;
  /** Resume this file (`--session`), or start a new session with a fixed id (`--session-id`, used to restart an unsaved session), or a fresh one. */
  session: { file: string } | { id: string } | null;
  /**
   * Passed as `--session-dir` on every spawn (`piSessionDir`). It outranks the `sessionDir` setting
   * that pi reads from the project's `.pi/settings.json` before trust is decided.
   */
  sessionDir: string;
  /** Project `.pi/` resources: load (`approve`), ignore (`deny`), or no flag (project has no `.pi/`). */
  trust: 'approve' | 'deny' | 'none';
  /** Load pi's built-in codemode extension and tool (project sessions only). */
  codemode: boolean;
  /** Our extensions (absolute .js paths), loaded with `-e` after `--no-extensions`. */
  extensions: string[];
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
    args.push('--tools', '', '--no-skills', '--no-context-files');
  } else if (spec.codemode) {
    args.push('-e', 'builtin:codemode', '--tools', '+codemode');
  }
  for (const extension of spec.extensions) args.push('-e', extension);
  if (spec.kind === 'project' && spec.trust === 'approve') args.push('--approve');
  if (spec.kind === 'project' && spec.trust === 'deny') args.push('--no-approve');
  return args;
}

/**
 * The session directory pi uses when nothing overrides it, so pinned sessions keep pi's layout
 * (`<agentDir>/sessions/--<cwd>--/`, scanned by src/main/sessions/session-index.ts). A resumed file
 * keeps its own folder, as `SessionManager.open` does without a session dir; otherwise the folder
 * is derived from the cwd as `getDefaultSessionDirPath` in pi's core/session-manager.js does.
 * @param agentDir pi agent dir.
 * @param cwd pi's working directory as pi sees it (`process.cwd()`: the realpath).
 * @param sessionFile The session file being resumed, if any.
 * @returns Absolute session directory.
 */
export function piSessionDir(agentDir: string, cwd: string, sessionFile?: string): string {
  if (sessionFile) return path.dirname(path.resolve(sessionFile));
  const encoded = `--${path.resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
  return path.join(path.resolve(agentDir), 'sessions', encoded);
}

/** Inputs of the child environment. */
export interface EnvInput {
  /** The parent's environment (copied, then filtered). */
  base: NodeJS.ProcessEnv;
  /** pi agent dir (`<userData>/pi`). */
  agentDir: string;
  /** Checkpoint blob store root. */
  checkpointDir: string;
  /** Task list folder (src/shared/tasks.ts). */
  tasksDir: string;
  /** Bundled fd/rg directory, put first on PATH; null when not available. */
  binDir: string | null;
  /** Provider env vars from the secret store (e.g. `{ OPENCODE_API_KEY: '...' }`); they win over `base`. */
  apiKeys: Record<string, string>;
  /** Target platform (PATH key and separator). */
  platform: NodeJS.Platform;
  /** Subagent nesting depth for the subagents extension (src/shared/subagents.ts); 0 = no subagents. */
  subagentDepth: number;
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
  env[CHECKPOINT_DIR_ENV] = input.checkpointDir;
  env[TASKS_DIR_ENV] = input.tasksDir;
  env[SUBAGENT_DEPTH_ENV] = String(input.subagentDepth);
  env['ELECTRON_RUN_AS_NODE'] = '1';
  if (input.binDir) {
    // Windows env keys are case-insensitive; reuse whatever spelling the parent had ("Path").
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
    const delimiter = input.platform === 'win32' ? path.win32.delimiter : path.posix.delimiter;
    env[pathKey] = [input.binDir, env[pathKey]].filter(Boolean).join(delimiter);
  }
  return env;
}
