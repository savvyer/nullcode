import { spawn } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from '../../scripts/build.mjs';
import { isAddedProvider, OPENCODE_GO, parseModelRef, storedKeyEnv, type CatalogState, type ModelInfo } from '../../src/shared/api.ts';
import { Emitter } from '../../src/shared/emitter.ts';
import { AppFailure } from '../../src/shared/errors.ts';
import type { CatalogEvents } from '../../src/main/catalog/catalog.ts';
import { CheckpointService } from '../../src/main/checkpoints.ts';
import { FileService } from '../../src/main/files.ts';
import { appResources, dataPaths, type DataPaths } from '../../src/main/paths.ts';
import { commandLister } from '../../src/main/pi/commands.ts';
import { PiHost, type PiLauncher } from '../../src/main/pi/host.ts';
import { SessionIndex } from '../../src/main/sessions/session-index.ts';
import { SessionService, type Clock, type SessionServiceDeps } from '../../src/main/sessions/service.ts';
import { piChild } from '../../src/main/sandbox/launcher.ts';
import { Places, type SandboxGit } from '../../src/main/sandbox/places.ts';
import { git } from '../../src/main/worktrees.ts';
import { GIT_ENV } from './git.ts';
import { AppSettingsStore } from '../../src/main/settings.ts';
import { McpStore } from '../../src/main/mcp.ts';
import { fakeCrypto } from './crypto.ts';

export interface HarnessOptions {
  /** Temporary root: out/, userData/ and HOME live here. */
  root: string;
  modelsJson: string;
  /** The OpenCode key pi gets, read at each spawn; null for none. */
  apiKey: () => string | null;
  /** More key variables pi gets at each spawn (added providers' `storedKeyEnv`). */
  moreKeys?: () => Record<string, string>;
  fdPath?: string | null;
  /** `resources/bin/<target>` to put on pi's PATH, or null. */
  binDir?: string | null;
  clock?: Clock;
  /** File that gets every connection and DNS lookup of the pi processes (helpers/net-log.ts). */
  netLog?: string;
  /** Starts pi; by default a plain Node process (`nodeLauncher`). */
  launch?: PiLauncher;
  /** Containers of sandboxed sessions; without it a sandbox cannot start, and without its `git` the host's runs. */
  sandbox?: (parts: { host: PiHost; paths: DataPaths; resources: { piEntry: string; piPackage: string; piPackageDir: string } }) => SessionServiceDeps['sandbox'] & { git?: SandboxGit };
}

const noSandbox: SessionServiceDeps['sandbox'] = {
  prepare: async () => { throw new AppFailure('docker-unavailable', 'no Docker in this test'); },
  reset: async () => {},
  githubToken: async () => null,
};

export interface Harness {
  paths: DataPaths;
  places: Places;
  settings: AppSettingsStore;
  index: SessionIndex;
  host: PiHost;
  service: SessionService;
  checkpoints: CheckpointService;
  mcp: McpStore;
  resources: { piEntry: string; piPackage: string };
  close(): Promise<void>;
}

/** pi as a plain Node child process (`node <entry> <args>`), in place of the app's utility process. */
export function nodeLauncher(nodePath: string): PiLauncher {
  return (options) => {
    return piChild(spawn(nodePath, [options.entry, ...options.args], { cwd: options.cwd, env: options.env, stdio: 'pipe', windowsHide: true }));
  };
}

/** Sends a prompt and waits until the run it starts has settled. */
export async function settledTurn({ service }: Harness, sessionId: string, text: string, move?: Parameters<SessionService['prompt']>[3]): Promise<void> {
  const settled = service.waitFor('pi.event', (e) => e.sessionId === sessionId && e.event.type === 'agent_settled', 30_000);
  await service.prompt(sessionId, text, [], move);
  await settled;
}

/** Kills a session's pi process, as a crash would. */
export async function killPi(harness: Harness, sessionId: string): Promise<void> {
  const crashed = harness.service.waitFor('pi.crashed', (p) => p.sessionId === sessionId);
  harness.service.processOf(sessionId)!.child.kill();
  await crashed;
}

export async function startHarness(options: HarnessOptions): Promise<Harness> {
  const outDir = path.join(options.root, 'out');
  await build({ outDir });
  // As in backend.ts: data paths in realpath form, as pi reports them.
  const paths = dataPaths(path.join(await realpath(options.root), 'userData'));
  for (const dir of [paths.agentDir, paths.sessionsDir, paths.noFolderDir, paths.worktreesDir]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(paths.agentDir, 'models.json'), options.modelsJson);
  const settings = new AppSettingsStore(paths.appSettingsFile, 'en');
  await settings.load();
  const places = new Places(paths, (place, cwd, args) => (sandbox.git ? sandbox.git(place, cwd, args) : git(cwd, args)));
  const index = new SessionIndex(places, paths);
  const host = new PiHost({ launch: options.launch ?? nodeLauncher(process.execPath), stopGraceMs: 2000 });
  const secrets = Object.assign(new Emitter<{ changed: Record<string, never> }>(), {
    envKeys: async (): Promise<Record<string, string>> => {
      const key = options.apiKey();
      return { ...(key ? { [storedKeyEnv(OPENCODE_GO)]: key } : {}), ...options.moreKeys?.() };
    },
    hasKey: (provider: string) => isAddedProvider(provider) || options.apiKey() !== null,
  });
  const mcp = new McpStore(paths.mcpServersFile, fakeCrypto());
  await mcp.load();
  const catalog = Object.assign(new Emitter<CatalogEvents>(), { find: (ref: string) => ({ ref, ...parseModelRef(ref) }) as ModelInfo, state: { models: [] as ModelInfo[] } as CatalogState });
  const { piEntry, piPackage, piPackageDir } = appResources({ outDir, resourcesDir: path.join(options.root, 'resources') });
  const sandbox: SessionServiceDeps['sandbox'] & { git?: SandboxGit } = options.sandbox?.({ host, paths, resources: { piEntry, piPackage, piPackageDir } }) ?? noSandbox;
  const service = new SessionService({
    host,
    index,
    places,
    sandbox,
    settings,
    files: new FileService(options.fdPath ?? null),
    secrets,
    mcp,
    catalog,
    gitBash: () => ({ status: 'not-needed' }),
    listCommands: commandLister({ launch: options.launch ?? nodeLauncher(process.execPath), piEntry, piPackage, env: { base: { PATH: process.env['PATH'] ?? '', HOME: options.root, USERPROFILE: options.root }, agentDir: paths.agentDir, sessionsDir: paths.sessionsDir, worktreesDir: paths.worktreesDir, platform: process.platform } }),
    paths,
    resources: { piEntry, piPackage, binDir: options.binDir ?? null },
    // The home folder is temporary (USERPROFILE on Windows): pi looks for skills in it.
    baseEnv: {
      PATH: process.env['PATH'] ?? '',
      HOME: options.root,
      USERPROFILE: options.root,
      ...GIT_ENV,
      ...(options.netLog ? { NODE_OPTIONS: `--import=${pathToFileURL(path.join(import.meta.dirname, 'net-log.ts')).href}`, NETLOG_FILE: options.netLog } : {}),
    },
    platform: process.platform,
    ...(options.clock ? { clock: options.clock } : {}),
  });
  await service.loadBranches();
  const checkpoints = new CheckpointService((id) => service.sessionsDirOf(id), (id) => service.ensure(id));
  return {
    paths,
    places,
    settings,
    index,
    host,
    service,
    checkpoints,
    mcp,
    resources: { piEntry, piPackage },
    close: async () => {
      await service.shutdown();
      index.close();
    },
  };
}
