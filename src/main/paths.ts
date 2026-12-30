/** All data lives under Electron's userData (not user-configurable); pi's agent dir is `<userData>/pi`. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInside, samePath } from './fs-util.ts';

export interface DataPaths {
  userData: string;
  /** pi agent dir (`PI_CODING_AGENT_DIR`): settings.json, models.json; no sessions. */
  agentDir: string;
  /** Every session, flat: its transcript `<timestamp>_<id>.jsonl` and its data folder `<id>/` (src/shared/session-data.ts). */
  sessionsDir: string;
  /** Parent of the empty folders of sessions without a project folder. */
  noFolderDir: string;
  /** `justchats/`: where nullcode 0.7 and older put them; those sessions keep that cwd (pi cannot change it). */
  legacyNoFolderDir: string;
  /** Session git worktrees `<name>/` and their records `<name>.worktree` (src/main/worktrees.ts). */
  worktreesDir: string;
  /** One folder per sandboxed project, laid out like userData (src/main/sandbox/places.ts). */
  sandboxesDir: string;
  /** pi and nullcode's extensions as files, for the containers (src/main/sandbox/runtime.ts). */
  sandboxRuntimeDir: string;
  appSettingsFile: string;
  secretsFile: string;
  catalogCacheFile: string;
  /** Added providers and their last fetched model lists (src/main/catalog/catalog.ts). */
  addedProvidersFile: string;
  /** MCP servers of Settings → MCP, their secrets encrypted (src/main/mcp.ts). */
  mcpServersFile: string;
  windowStateFile: string;
  /** The downloaded update (src/main/updates.ts); emptied at start. */
  updatesDir: string;
  /** Parents of branches whose own file does not name them (src/main/sessions/service.ts). */
  branchesFile: string;
}

export function dataPaths(userData: string): DataPaths {
  const agentDir = path.join(userData, 'pi');
  return {
    userData,
    agentDir,
    sessionsDir: path.join(userData, 'sessions'),
    noFolderDir: path.join(userData, 'nofolder'),
    legacyNoFolderDir: path.join(userData, 'justchats'),
    worktreesDir: path.join(userData, 'worktrees'),
    sandboxesDir: path.join(userData, 'sandboxes'),
    sandboxRuntimeDir: path.join(userData, 'sandbox-runtime'),
    appSettingsFile: path.join(userData, 'settings.json'),
    secretsFile: path.join(userData, 'secrets.json'),
    catalogCacheFile: path.join(userData, 'catalog.json'),
    addedProvidersFile: path.join(userData, 'providers.json'),
    mcpServersFile: path.join(userData, 'mcp.json'),
    updatesDir: path.join(userData, 'updates'),
    windowStateFile: path.join(userData, 'window.json'),
    branchesFile: path.join(userData, 'branches.json'),
  };
}

export interface AppResources {
  /** pi's `dist/bundle/rpc-entry.js`. */
  piEntry: string;
  /** Entry of pi's utility process, which runs `piEntry` (src/main/pi/stdin-bridge.ts). */
  piBridge: string;
  /** Directory of pi-coding-agent's package (for its bundled data files). */
  piPackageDir: string;
  /**
   * Our built pi package (`pi-package/`), loaded with `-e`. Its manifest lists the extensions in
   * load order: prompt.js last, since it renders the rules the others add.
   */
  piPackage: string;
  /** `resources/bin/<platform>-<arch>` with fd and rg, or null when it was not fetched. */
  binDir: string | null;
  /** Built from src/main/speech/process.ts. */
  speechEntry: string;
  /** `resources/speech` with the voice input model, or null when it was not fetched. */
  speechDir: string | null;
}

/**
 * Resolves pi's RPC entry. The package exports `./rpc-entry` with an `import` condition only, so
 * `require.resolve` fails.
 */
export function resolvePiEntry(): string {
  return fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent/rpc-entry'));
}

/**
 * @param options `outDir`: the build output root (out/); `resourcesDir`: where `bin/` lives
 *   (repo `resources/` in development, `process.resourcesPath` when packaged).
 */
export function appResources(options: { outDir: string; resourcesDir: string; platform?: NodeJS.Platform; arch?: string }): AppResources {
  const piEntry = resolvePiEntry();
  const binDir = path.join(options.resourcesDir, 'bin', `${options.platform ?? process.platform}-${options.arch ?? process.arch}`);
  const speechDir = path.join(options.resourcesDir, 'speech');
  return {
    piEntry,
    piBridge: path.join(options.outDir, 'main', 'pi-bridge.js'),
    piPackageDir: path.resolve(path.dirname(piEntry), '..', '..'),
    piPackage: path.join(options.outDir, 'pi-package'),
    binDir: existsSync(binDir) ? binDir : null,
    speechEntry: path.join(options.outDir, 'main', 'speech.js'),
    speechDir: existsSync(speechDir) ? speechDir : null,
  };
}

/**
 * Finds a file of another package the way Node resolves dependencies: walk up from `fromDir`
 * looking in `node_modules/<pkg>`. Used for pi-ai's bundled model data, which its `exports` hide.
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

export type NoFolderPaths = Pick<DataPaths, 'noFolderDir' | 'legacyNoFolderDir'>;

/** Whether `p` is a parent of sessions' own folders or lies inside one. */
export function inNoFolderDirs(paths: NoFolderPaths, p: string): boolean {
  return isPathInside(paths.noFolderDir, p) || isPathInside(paths.legacyNoFolderDir, p);
}

/** Whether `cwd` is a session's own folder: inside a parent of them, never the parent itself. */
export function isNoFolder(paths: NoFolderPaths, cwd: string): boolean {
  return inNoFolderDirs(paths, cwd) && !samePath(paths.noFolderDir, cwd) && !samePath(paths.legacyNoFolderDir, cwd);
}
