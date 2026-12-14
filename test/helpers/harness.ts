import { spawn } from 'node:child_process';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from '../../scripts/build.mjs';
import { isAddedProvider, parseModelRef, type ModelInfo } from '../../src/shared/api.ts';
import { Emitter } from '../../src/shared/emitter.ts';
import type { CatalogEvents } from '../../src/main/catalog/catalog.ts';
import { CheckpointService } from '../../src/main/checkpoints.ts';
import { FileService } from '../../src/main/files.ts';
import { appResources, dataPaths, type DataPaths } from '../../src/main/paths.ts';
import { PiHost, type PiLauncher } from '../../src/main/pi/host.ts';
import { SessionIndex } from '../../src/main/sessions/session-index.ts';
import { SessionService, type Clock } from '../../src/main/sessions/service.ts';
import { WorktreeStore } from '../../src/main/worktrees.ts';
import { GIT_ENV } from './git.ts';
import { AppSettingsStore } from '../../src/main/settings.ts';
import { McpStore } from '../../src/main/mcp.ts';
import type { SecretCrypto } from '../../src/main/secrets.ts';

/** Stands in for the OS secret store, which tests cannot use: reversible, and never the plain text. */
export const fakeCrypto: SecretCrypto = {
  isEncryptionAvailable: async () => true,
  encryptString: async (plain) => Buffer.from(`enc:${Buffer.from(plain).toString('base64')}`),
  decryptString: async (encrypted) => ({ result: Buffer.from(encrypted.toString().slice(4), 'base64').toString(), shouldReEncrypt: false }),
  backend: () => 'keychain',
};

export interface HarnessOptions {
  /** Temporary root: out/, userData/ and HOME live here. */
  root: string;
  modelsJson: string;
  /** The OpenCode key pi gets, read at each spawn; null for none. */
  apiKey: () => string | null;
  /** More key variables pi gets at each spawn (added providers' `addedKeyEnv`). */
  moreKeys?: () => Record<string, string>;
  fdPath?: string | null;
  /** `resources/bin/<target>` to put on pi's PATH, or null. */
  binDir?: string | null;
  clock?: Clock;
  /** File that gets every connection and DNS lookup of the pi processes (helpers/net-log.ts). */
  netLog?: string;
}

export interface Harness {
  paths: DataPaths;
  settings: AppSettingsStore;
  index: SessionIndex;
  host: PiHost;
  service: SessionService;
  checkpoints: CheckpointService;
  mcp: McpStore;
  close(): Promise<void>;
}

/** pi as a plain Node child process (`node <entry> <args>`), in place of the app's utility process. */
function nodeLauncher(nodePath: string): PiLauncher {
  return (options) => {
    const child = spawn(nodePath, [options.entry, ...options.args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return {
      get pid() { return child.pid; },
      stdin: child.stdin,
      stdout: child.stdout,
      stderr: child.stderr,
      terminate: () => { child.kill('SIGTERM'); },
      kill: () => { child.kill('SIGKILL'); },
      onExit: (listener) => { child.once('exit', (code, signal) => listener(code, signal)); },
      onError: (listener) => { child.once('error', listener); },
    };
  };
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
  const worktrees = new WorktreeStore(paths.worktreesDir);
  const index = new SessionIndex(paths.sessionsDir, paths, {}, worktrees);
  const host = new PiHost({ launch: nodeLauncher(process.execPath), stopGraceMs: 2000 });
  const secrets = Object.assign(new Emitter<{ changed: Record<string, never> }>(), {
    envKeys: async (): Promise<Record<string, string>> => {
      const key = options.apiKey();
      return { ...(key ? { OPENCODE_API_KEY: key } : {}), ...options.moreKeys?.() };
    },
    hasKey: (provider: string) => isAddedProvider(provider) || options.apiKey() !== null,
  });
  const mcp = new McpStore(paths.mcpServersFile, fakeCrypto);
  await mcp.load();
  const catalog = Object.assign(new Emitter<CatalogEvents>(), { find: (ref: string) => ({ ref, ...parseModelRef(ref) }) as ModelInfo });
  const { piEntry, piPackage } = appResources({ outDir, resourcesDir: path.join(options.root, 'resources') });
  const service = new SessionService({
    host,
    index,
    worktrees,
    settings,
    files: new FileService(options.fdPath ?? null),
    secrets,
    mcp,
    catalog,
    gitBash: () => ({ status: 'not-needed' }),
    paths,
    resources: { piEntry, piPackage, binDir: options.binDir ?? null },
    // HOME is temporary: pi reads ~/.agents/skills.
    baseEnv: {
      PATH: process.env['PATH'] ?? '',
      HOME: options.root,
      ...GIT_ENV,
      ...(options.netLog ? { NODE_OPTIONS: `--import=${pathToFileURL(path.join(import.meta.dirname, 'net-log.ts')).href}`, NETLOG_FILE: options.netLog } : {}),
    },
    platform: process.platform,
    ...(options.clock ? { clock: options.clock } : {}),
  });
  const checkpoints = new CheckpointService(paths.sessionsDir, (id) => service.ensure(id));
  return {
    paths,
    settings,
    index,
    host,
    service,
    checkpoints,
    mcp,
    close: async () => {
      await service.shutdown();
      index.close();
    },
  };
}
