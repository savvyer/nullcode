/**
 * The IPC handlers are registered at once and wait for the services, so the window can open while
 * the stores load (independent loads run concurrently).
 */
import { app, clipboard, dialog, ipcMain, nativeTheme, net, powerSaveBlocker, safeStorage, shell, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { OPENCODE_GO, type EventMap, type EventName, type GitBashStatus, type SystemInfo } from '../shared/api.ts';
import { AppFailure, errorMessage, fail } from '../shared/errors.ts';
import { CALL_NAMES, callChannel, EVENT_NAMES, IPC } from '../shared/ipc.ts';
import { BROWSER_REPLY_COMMAND, type BrowserReply } from '../shared/browser.ts';
import { encodeArg } from '../shared/extension-rpc.ts';
import { BrowserService } from './browser/service.ts';
import { createHandlers, dispatch, type Handler, type Handlers } from './api.ts';
import { keepAwake } from './keep-awake.ts';
import { ModelCatalog } from './catalog/catalog.ts';
import { llamaLister } from './catalog/llama.ts';
import { commandLister } from './pi/commands.ts';
import { mcpChecker } from './pi/mcp-check.ts';
import { ChangesService } from './changes.ts';
import { CheckpointService } from './checkpoints.ts';
import { SubagentService } from './subagents.ts';
import { ProcessService } from './processes.ts';
import { FileService } from './files.ts';
import { detectGitBash } from './git-bash.ts';
import { openInEditor } from './editor.ts';
import { adoptShellEnv } from './shell-env.ts';
import { openTerminal } from './terminal.ts';
import { appResources, dataPaths, findPackageFile } from './paths.ts';
import { PiHost } from './pi/host.ts';
import { utilityLauncher } from './pi/utility.ts';
import { backendName, SecretStore, type SecretCrypto } from './secrets.ts';
import { McpStore } from './mcp.ts';
import { SessionIndex } from './sessions/session-index.ts';
import { Docker } from './sandbox/docker.ts';
import { containerLauncher } from './sandbox/launcher.ts';
import { Places } from './sandbox/places.ts';
import { SandboxService } from './sandbox/service.ts';
import { SessionService } from './sessions/service.ts';
import { AppSettingsStore } from './settings.ts';
import { SpeechService } from './speech/service.ts';
import { launchSpeech } from './speech/utility.ts';
import { electronHost } from './update-host.ts';
import { updateInstaller } from './update-installer.ts';
import { GITHUB_RELEASES, UpdateService, type ReleaseSource } from './updates.ts';
import { gitRaw, READ_ENV, renameLegacyRecords, type GitRunner } from './worktrees.ts';

export interface BackendOptions {
  /** Build output root (out/). */
  outDir: string;
  /** The window that receives events (may change; null while closed). */
  window: () => BrowserWindow | null;
  assertTrustedSender: (event: IpcMainInvokeEvent) => void;
  /** Fetch the model list once at startup (off in smoke and e2e runs, which stay offline). */
  fetchCatalogAtStart: boolean;
  /** Take over the user's login shell environment (off in smoke and e2e runs). */
  shellEnv: boolean;
  /** Accept `http://127.0.0.1` model base URLs from the catalog cache (e2e runs against a local fake server). */
  allowLoopbackHttp: boolean;
  /** Replaces the folder dialog (e2e runs); null shows the dialog. */
  pickFolder: (() => Promise<string | null>) | null;
  /** Provider keys by variable that an e2e run hands in; empty otherwise (`SecretStore`). */
  fixedKeys: Record<string, string>;
  /** Where releases come from instead of GitHub (the update check of a test build); null otherwise. */
  releases: ReleaseSource | null;
}

export interface Backend {
  /** Resolves once every service is up; rejects when startup failed (calls then answer `internal`). */
  ready: Promise<void>;
  hasKey(): Promise<boolean>;
  shutdown(): Promise<void>;
}

interface Services {
  handlers: Handlers;
  secrets: SecretStore;
  index: SessionIndex;
  sessions: SessionService;
  browser: BrowserService;
  sandbox: SandboxService;
  speech: SpeechService;
}

export function startBackend(options: BackendOptions): Backend {
  const started = startServices(options);
  for (const name of CALL_NAMES) {
    ipcMain.handle(callChannel(name), async (event, arg: unknown) => {
      options.assertTrustedSender(event);
      let services: Services;
      try {
        services = await started;
      } catch (error) {
        return fail('internal', `the backend failed to start: ${errorMessage(error)}`);
      }
      return dispatch(services.handlers[name] as Handler<unknown>, arg);
    });
  }
  return {
    ready: started.then(() => undefined),
    hasKey: async () => (await started).secrets.status().then((s) => s.hasKey),
    shutdown: async () => {
      const services = await started.catch(() => null);
      if (!services) return;
      services.index.close();
      services.browser.shutdown();
      services.speech.shutdown();
      await services.sessions.shutdown();
      services.sandbox.shutdown();
    },
  };
}

async function startServices(options: BackendOptions): Promise<Services> {
  // Not awaited here: a slow shell must not hold up the window. What starts the user's programs waits for it.
  const hostEnv = options.shellEnv ? adoptShellEnv() : process.env;
  // The realpath of userData: pi reports realpaths (cwd, session files), so every data path is
  // compared in that form (a temp or symlinked profile such as /var → /private/var).
  await mkdir(app.getPath('userData'), { recursive: true });
  const paths = dataPaths(await realpath(app.getPath('userData')));
  await Promise.all([paths.agentDir, paths.sessionsDir, paths.noFolderDir, paths.worktreesDir].map((dir) => mkdir(dir, { recursive: true })));
  await renameLegacyRecords(paths.worktreesDir);
  const resourcesDir = app.isPackaged ? process.resourcesPath : path.join(options.outDir, '..', 'resources');
  const resources = appResources({ outDir: options.outDir, resourcesDir });
  const exe = process.platform === 'win32' ? '.exe' : '';
  const fdPath = resources.binDir && existsSync(path.join(resources.binDir, `fd${exe}`)) ? path.join(resources.binDir, `fd${exe}`) : null;
  const rgPresent = !!resources.binDir && existsSync(path.join(resources.binDir, `rg${exe}`));
  const piVersion = readPiVersion(resources.piPackageDir);

  const settings = new AppSettingsStore(paths.appSettingsFile, app.getLocale().toLowerCase().startsWith('ru') ? 'ru' : 'en');
  const crypto: SecretCrypto = {
    isEncryptionAvailable: () => safeStorage.isAsyncEncryptionAvailable(),
    encryptString: (plain) => safeStorage.encryptStringAsync(plain),
    decryptString: (encrypted) => safeStorage.decryptStringAsync(encrypted),
    backend: () => backendName(process.platform, process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined),
  };
  const secrets = new SecretStore(paths.secretsFile, crypto, options.fixedKeys);
  const mcp = new McpStore(paths.mcpServersFile, crypto);
  /** For the pi processes without a session, which only list something. */
  const lister = {
    launch: utilityLauncher(resources.piBridge),
    piEntry: resources.piEntry,
    piPackage: resources.piPackage,
    env: { base: hostEnv, agentDir: paths.agentDir, sessionsDir: paths.sessionsDir, worktreesDir: paths.worktreesDir, platform: process.platform },
  };
  const catalog = new ModelCatalog({
    cacheFile: paths.catalogCacheFile,
    modelsJsonFile: path.join(paths.agentDir, 'models.json'),
    builtinsDir: builtinsDir(findPackageFile(resources.piPackageDir, '@earendil-works/pi-ai', 'dist/providers/data/opencode-go.json')),
    fetch: (url, init) => net.fetch(url, init),
    allowLoopbackHttp: options.allowLoopbackHttp,
    addedFile: paths.addedProvidersFile,
    keyOf: (provider) => secrets.addedKey(provider),
    goKey: () => secrets.hasKey(OPENCODE_GO),
    listLlama: llamaLister(lister),
  });
  const places = new Places(paths, (place, cwd, args) => sandbox.git(place, cwd, args));
  const index = new SessionIndex(places, paths);
  // The window's native parts (title bar, scrollbars, dialogs) and the page's prefers-color-scheme
  // follow it; applied as soon as the settings load, so the open window switches early.
  const applyTheme = () => { nativeTheme.themeSource = settings.get().theme; };
  await Promise.all([settings.load().then(applyTheme), secrets.load(), mcp.load(), catalog.init(), index.refresh()]);
  settings.on('changed', ({ parts }) => { if (parts.includes('theme')) applyTheme(); });
  await index.watch();

  const gitBash = (): GitBashStatus => detectGitBash({ platform: process.platform, env: process.env, exists: (file) => existsSync(file) });
  const docker = new Docker(hostEnv);
  const onHost = utilityLauncher(resources.piBridge);
  const inContainer = containerLauncher(docker);
  const host = new PiHost({ launch: (start) => (start.container ? inContainer : onHost)(start) });
  const sandbox: SandboxService = new SandboxService({ docker, host, paths, resources });
  keepAwake(host, () => {
    // The system stays up; the display may still turn off.
    const id = powerSaveBlocker.start('prevent-app-suspension');
    return () => { powerSaveBlocker.stop(id); };
  });
  const files = new FileService(fdPath);
  const browser = new BrowserService({
    window: options.window,
    sessionsDirOf: (id) => sessions.sessionsDirOf(id),
    forward: (id, url) => {
      const own = sessions.sandboxOf(id);
      return own && sandbox.forward(own, url);
    },
  });
  const sessions: SessionService = new SessionService({
    host,
    index,
    places,
    sandbox,
    settings,
    files,
    listCommands: commandLister(lister),
    secrets,
    mcp,
    catalog,
    gitBash,
    elements: browser,
    paths,
    resources,
    baseEnv: hostEnv,
    platform: process.platform,
  });
  await sessions.syncPiSettings();
  // Not for a user without sandboxes: it runs the docker command.
  if (places.all().length > 1) void sandbox.sweep().catch((error: unknown) => console.error(`nullcode: sandbox sweep failed: ${errorMessage(error)}`));
  await sessions.loadBranches();
  // Chosen now, before bridge calls run; removed in the background.
  void sessions.sweepWorktrees().catch((error: unknown) => console.error(`nullcode: worktree sweep failed: ${errorMessage(error)}`));
  const checkpoints = new CheckpointService((id) => sessions.sessionsDirOf(id), (id) => sessions.ensure(id));
  const changes = new ChangesService({
    checkpoints,
    folderOf: (id) => {
      const s = sessions.list().find((x) => x.id === id);
      if (!s) throw new AppFailure('not-found', `session ${id} not found`);
      const place = places.of(sessions.sessionsDirOf(id));
      const own = place.sandbox;
      const git: GitRunner = own
        ? (cwd, args) => sandbox.git(place, cwd, args)
        : (cwd, args) => gitRaw(cwd, args, READ_ENV);
      return { cwd: s.cwd, git: s.kind === 'nofolder' ? null : git, confined: own && [...(own.folders ?? [own.project]), place.worktrees.dir] };
    },
  });
  const subagents = new SubagentService(() => places.all().map((p) => p.sessionsDir), (id) => sessions.processOf(id), (id) => sessions.ensure(id));
  const processes = new ProcessService(() => places.all().map((p) => p.sessionsDir), (id) => sessions.processOf(id));

  const { speechDir } = resources;
  const speech = new SpeechService({
    launch: speechDir ? () => launchSpeech(resources.speechEntry, speechDir) : null,
    language: () => settings.get().speechLanguage,
  });

  const systemInfo = (): SystemInfo => ({
    platform: process.platform,
    arch: process.arch,
    appVersion: app.getVersion(),
    piVersion,
    versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node },
    dataDir: paths.userData,
    gitBash: gitBash(),
    tools: { fd: fdPath !== null, rg: rgPresent },
  });

  const updates = new UpdateService({
    fetch: (url, init) => net.fetch(url, init),
    source: options.releases ?? GITHUB_RELEASES,
    currentVersion: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    dir: paths.updatesDir,
    installer: () => (app.isPackaged ? updateInstaller(process.platform, process.execPath, electronHost) : Promise.resolve(null)),
  });
  void updates.clean();

  const pick = async (properties: NonNullable<Electron.OpenDialogOptions['properties']>) => {
    const win = options.window();
    const result = win ? await dialog.showOpenDialog(win, { properties }) : await dialog.showOpenDialog({ properties });
    return result.canceled ? [] : result.filePaths;
  };
  const handlers = createHandlers({
    sessions,
    index,
    places,
    sandbox,
    settings,
    secrets,
    mcp,
    checkMcp: mcpChecker(lister),
    catalog,
    files,
    checkpoints,
    changes,
    subagents,
    processes,
    speech,
    systemInfo,
    updates,
    pickFolder: options.pickFolder ?? (async () => (await pick(['openDirectory', 'createDirectory']))[0] ?? null),
    pickFiles: () => pick(['openFile', 'multiSelections']),
    revealDataFolder: async () => {
      const error = await shell.openPath(paths.userData);
      if (error) throw new Error(error);
    },
    openExternal: (url) => shell.openExternal(url),
    writeClipboard: (text) => clipboard.writeText(text),
    openTerminal,
    revealFile: (file) => shell.showItemInFolder(file),
    openInEditor,
    browser,
  });

  const send = <K extends EventName>(name: K, payload: EventMap[K]) => {
    const win = options.window();
    if (win && !win.isDestroyed()) win.webContents.send(IPC.event, { name, payload });
  };
  for (const name of EVENT_NAMES) {
    if (name === 'catalog.updated' || name === 'updates.state' || name === 'browser.state' || name === 'browser.picked' || name === 'browser.download') continue;
    sessions.on(name, (payload) => send(name, payload as EventMap[typeof name]));
  }
  catalog.on('updated', (state) => send('catalog.updated', state));
  updates.on('state', (state) => send('updates.state', state));
  browser.on('state', (payload) => send('browser.state', payload));
  browser.on('picked', (payload) => send('browser.picked', payload));
  browser.on('download', (payload) => send('browser.download', payload));
  // An unsaved session re-created under a new id keeps its tabs.
  sessions.on('session.replaced', ({ previousId, sessionId, reason }) => { if (reason === 'restart') browser.renameSession(previousId, sessionId); });
  // Tool calls of the agents: the reply goes back as an extension command (src/shared/browser.ts).
  host.on('browser', ({ process: proc, request }) => {
    const sessionId = proc.sessionId;
    // A picture is a file pi reads, by the name it has there.
    const named = (value: BrowserReply): BrowserReply => (value.ok && value.image ? { ...value, image: { ...value.image, file: proc.toPi(value.image.file) } } : value);
    const reply = sessionId ? browser.handle(sessionId, request) : Promise.resolve({ ok: false as const, message: 'the session has no id yet' });
    void reply
      .then((value) => proc.callExtension(`/${BROWSER_REPLY_COMMAND}`, [request.id, encodeArg(named(value))]))
      .then((result) => { if (!result.ok && proc.phase === 'ready') console.error(`nullcode: browser reply failed: ${result.error.message}`); })
      .catch((error: unknown) => console.error(`nullcode: browser reply failed: ${errorMessage(error)}`));
  });

  // A changed models.json restarts pi processes through the catalog's `modelsJsonChanged` event.
  if (options.fetchCatalogAtStart) {
    void catalog.refresh();
    // A key added later: the list was not asked for at start.
    secrets.on('changed', () => { if (secrets.hasKey(OPENCODE_GO) && catalog.state.source !== 'live') void catalog.refresh(); });
  }

  // Last resort if the process exits without the async shutdown (crash in main, app.exit).
  process.on('exit', () => host.killAllSync());

  return { handlers, secrets, index, sessions, browser, sandbox, speech };
}

function readPiVersion(packageDir: string): string {
  try {
    const value = JSON.parse(readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof value.version === 'string' ? value.version : 'unknown';
  } catch {
    // Unusual install layout: the version is informational only.
    return 'unknown';
  }
}

/** The folder of pi-ai's bundled model data, found through its OpenCode Go file. */
function builtinsDir(opencodeGoFile: string | null): string | null {
  return opencodeGoFile ? path.dirname(opencodeGoFile) : null;
}
