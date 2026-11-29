/**
 * Locations of everything nullcode reads and writes. All data lives under Electron's userData
 * (not user-configurable); pi's agent dir is `<userData>/pi`.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Paths derived from userData. */
export interface DataPaths {
  userData: string;
  /** pi agent dir (`PI_CODING_AGENT_DIR`): settings.json, models.json, sessions/. */
  agentDir: string;
  /** pi session files: `<agentDir>/sessions/--<cwd>--/*.jsonl`. */
  sessionsDir: string;
  /** Parent of the per-chat empty working folders of folderless chats. */
  chatsDir: string;
  /** Checkpoint blob store (one subdir per session id). */
  checkpointsDir: string;
  /** Subagent session files, by top-level session id (pi-extensions/subagents.ts). */
  subagentsDir: string;
  /** Task lists, one file per top-level session id (src/shared/tasks.ts). */
  tasksDir: string;
  /** App settings (language, defaults, projects, trust). */
  appSettingsFile: string;
  /** Encrypted API keys. */
  secretsFile: string;
  /** Cached OpenCode model list. */
  catalogCacheFile: string;
  /** Window size, position and maximized flag of the last launch. */
  windowStateFile: string;
}

/**
 * Derives every data path from userData.
 * @param userData `app.getPath('userData')`.
 * @returns The layout.
 */
export function dataPaths(userData: string): DataPaths {
  const agentDir = path.join(userData, 'pi');
  return {
    userData,
    agentDir,
    sessionsDir: path.join(agentDir, 'sessions'),
    chatsDir: path.join(userData, 'chats'),
    checkpointsDir: path.join(userData, 'checkpoints'),
    subagentsDir: path.join(agentDir, 'subagents'),
    // `agent/`: what the agent keeps between runs outside pi's own folder; one subfolder per kind.
    tasksDir: path.join(userData, 'agent', 'tasks'),
    appSettingsFile: path.join(userData, 'settings.json'),
    secretsFile: path.join(userData, 'secrets.json'),
    catalogCacheFile: path.join(userData, 'catalog.json'),
    windowStateFile: path.join(userData, 'window.json'),
  };
}

/** Paths of code and resources shipped with the app. */
export interface AppResources {
  /** pi's `dist/bundle/rpc-entry.js`. */
  piEntry: string;
  /** Directory of pi-coding-agent's package (for its bundled data files). */
  piPackageDir: string;
  /** Our built pi extensions (absolute .js paths) in load order. */
  extensions: string[];
  /** `resources/bin/<platform>-<arch>` with fd and rg, or null when it was not fetched. */
  binDir: string | null;
}

/**
 * Resolves pi's RPC entry. The package exports `./rpc-entry` with an `import` condition only, so
 * `require.resolve` fails (src/main/pi/pi-rpc.md §1).
 * @returns Absolute path of `rpc-entry.js`.
 */
export function resolvePiEntry(): string {
  return fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'));
}

/**
 * Locates shipped resources.
 * @param options `outDir`: the build output root (out/); `resourcesDir`: where `bin/` lives
 *   (repo `resources/` in development, `process.resourcesPath` when packaged).
 * @returns The resources.
 */
export function appResources(options: { outDir: string; resourcesDir: string; platform?: NodeJS.Platform; arch?: string }): AppResources {
  const piEntry = resolvePiEntry();
  const binDir = path.join(options.resourcesDir, 'bin', `${options.platform ?? process.platform}-${options.arch ?? process.arch}`);
  return {
    piEntry,
    piPackageDir: path.resolve(path.dirname(piEntry), '..', '..'),
    extensions: ['runtime-env.js', 'checkpoints.js', 'tasks.js', 'subagents.js'].map((name) => path.join(options.outDir, 'pi-extensions', name)),
    binDir: existsSync(binDir) ? binDir : null,
  };
}

/**
 * Finds a file of another package the way Node resolves dependencies: walk up from `fromDir`
 * looking in `node_modules/<pkg>`. Used for pi-ai's bundled model data, which its `exports` hide.
 * @param fromDir Directory to start in (a package that depends on `pkg`).
 * @param pkg Package name.
 * @param file Path inside the package.
 * @returns The absolute path, or null.
 */
export function findPackageFile(fromDir: string, pkg: string, file: string): string | null {
  let dir = path.resolve(fromDir);
  for (;;) {
    const candidate = path.join(dir, 'node_modules', ...pkg.split('/'), file);
    if (existsSync(candidate)) return candidate;
    // pnpm keeps a package's dependencies next to it, in the enclosing node_modules, which this
    // walk reaches two levels up from a scoped package.
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}
