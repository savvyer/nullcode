/** All data lives under Electron's userData (not user-configurable); pi's agent dir is `<userData>/pi`. */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface DataPaths {
  userData: string;
  /** pi agent dir (`PI_CODING_AGENT_DIR`): settings.json, models.json; no sessions. */
  agentDir: string;
  /** Every session, flat: its transcript `<timestamp>_<id>.jsonl` and its data folder `<id>/` (src/shared/session-data.ts). */
  sessionsDir: string;
  /** Parent of the per-chat empty working folders of "Just chat" sessions. */
  chatsDir: string;
  /** Session git worktrees `<name>/` and their records `<name>.json` (src/main/worktrees.ts). */
  worktreesDir: string;
  appSettingsFile: string;
  secretsFile: string;
  catalogCacheFile: string;
  windowStateFile: string;
}

export function dataPaths(userData: string): DataPaths {
  const agentDir = path.join(userData, 'pi');
  return {
    userData,
    agentDir,
    sessionsDir: path.join(userData, 'sessions'),
    chatsDir: path.join(userData, 'justchats'),
    worktreesDir: path.join(userData, 'worktrees'),
    appSettingsFile: path.join(userData, 'settings.json'),
    secretsFile: path.join(userData, 'secrets.json'),
    catalogCacheFile: path.join(userData, 'catalog.json'),
    windowStateFile: path.join(userData, 'window.json'),
  };
}

export interface AppResources {
  /** pi's `dist/bundle/rpc-entry.js`. */
  piEntry: string;
  /** Entry of pi's utility process, which runs `piEntry` (src/main/pi/stdin-bridge.ts). */
  piBridge: string;
  /** Directory of pi-coding-agent's package (for its bundled data files). */
  piPackageDir: string;
  /** Our built pi package (`pi-package/`), loaded with `-e` in project sessions. */
  piPackage: string;
  /** Its extensions (absolute .js paths) in the manifest's load order; prompt.js last, since it renders the rules the others add. */
  extensions: string[];
  /** `resources/bin/<platform>-<arch>` with fd and rg, or null when it was not fetched. */
  binDir: string | null;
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
  const piPackage = path.join(options.outDir, 'pi-package');
  const manifest = JSON.parse(readFileSync(path.join(piPackage, 'package.json'), 'utf8')) as { pi: { extensions: string[] } };
  return {
    piEntry,
    piBridge: path.join(options.outDir, 'main', 'pi-bridge.js'),
    piPackageDir: path.resolve(path.dirname(piEntry), '..', '..'),
    piPackage,
    extensions: manifest.pi.extensions.map((file) => path.join(piPackage, file)),
    binDir: existsSync(binDir) ? binDir : null,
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
