/**
 * nullcode's session service over the real pi, wired as the app does it without Electron: a fresh
 * build of out/ (for the pi extensions), data paths under a temporary root, models.json, the app
 * settings store, session index, pi host, session service and checkpoint service. Keys and the
 * model catalog are test doubles. Used by test/pi-host.test.ts and scripts/record-mock-session.ts.
 */
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from '../../scripts/build.mjs';
import { parseModelRef, type ModelInfo } from '../../src/shared/api.ts';
import { Emitter } from '../../src/shared/emitter.ts';
import type { CatalogEvents } from '../../src/main/catalog/catalog.ts';
import { CheckpointService } from '../../src/main/checkpoints.ts';
import { FileService } from '../../src/main/files.ts';
import { appResources, dataPaths, type DataPaths } from '../../src/main/paths.ts';
import { PiHost } from '../../src/main/pi/host.ts';
import { SessionIndex } from '../../src/main/sessions/session-index.ts';
import { SessionService, type Clock } from '../../src/main/sessions/service.ts';
import { WorktreeStore } from '../../src/main/worktrees.ts';
import { GIT_ENV } from './git.ts';
import { AppSettingsStore } from '../../src/main/settings.ts';

/** What `startHarness` needs. */
export interface HarnessOptions {
  /** Temporary root: out/, userData/ and HOME live here. */
  root: string;
  /** models.json content (`fakeModelsJson`). */
  modelsJson: string;
  /** The OpenCode key pi gets, read at each spawn; null for none. */
  apiKey: () => string | null;
  /** Bundled fd for the file service, or null. */
  fdPath?: string | null;
  /** `resources/bin/<target>` to put on pi's PATH, or null. */
  binDir?: string | null;
  clock?: Clock;
}

/** The wired services. */
export interface Harness {
  paths: DataPaths;
  settings: AppSettingsStore;
  index: SessionIndex;
  host: PiHost;
  service: SessionService;
  checkpoints: CheckpointService;
  /** Stops pi processes and the index watcher. */
  close(): Promise<void>;
}

/**
 * Builds out/ under `root` and wires the services.
 * @param options See `HarnessOptions`.
 * @returns The services.
 */
export async function startHarness(options: HarnessOptions): Promise<Harness> {
  const outDir = path.join(options.root, 'out');
  await build({ outDir });
  // As in backend.ts: data paths in realpath form, as pi reports them.
  const paths = dataPaths(path.join(await realpath(options.root), 'userData'));
  for (const dir of [paths.agentDir, paths.sessionsDir, paths.chatsDir, paths.worktreesDir]) await mkdir(dir, { recursive: true });
  await writeFile(path.join(paths.agentDir, 'models.json'), options.modelsJson);
  const settings = new AppSettingsStore(paths.appSettingsFile, 'en');
  await settings.load();
  const worktrees = new WorktreeStore(paths.worktreesDir);
  const index = new SessionIndex(paths.sessionsDir, paths.chatsDir, {}, worktrees);
  const host = new PiHost({ stopGraceMs: 2000 });
  const secrets = Object.assign(new Emitter<{ changed: Record<string, never> }>(), {
    envKeys: async (): Promise<Record<string, string>> => {
      const key = options.apiKey();
      return key ? { OPENCODE_API_KEY: key } : {};
    },
    hasKey: () => options.apiKey() !== null,
  });
  const catalog = Object.assign(new Emitter<CatalogEvents>(), { find: (ref: string) => ({ ref, ...parseModelRef(ref) }) as ModelInfo });
  const { piEntry, extensions } = appResources({ outDir, resourcesDir: path.join(options.root, 'resources') });
  const service = new SessionService({
    host,
    index,
    worktrees,
    settings,
    files: new FileService(options.fdPath ?? null),
    secrets,
    catalog,
    gitBash: () => ({ status: 'not-needed' }),
    paths,
    resources: { piEntry, extensions, binDir: options.binDir ?? null },
    nodePath: process.execPath,
    // HOME is temporary: pi reads ~/.agents/skills.
    baseEnv: { PATH: process.env['PATH'] ?? '', HOME: options.root, ...GIT_ENV },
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
    close: async () => {
      await service.shutdown();
      index.close();
    },
  };
}
