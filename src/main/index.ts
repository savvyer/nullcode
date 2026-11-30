/**
 * Electron main process: one sandboxed window that loads the renderer from the
 * `nullcode://app/` scheme, the IPC bridge (src/main/backend.ts wires the backend behind it),
 * the dev reload hook and smoke mode.
 *
 * Environment:
 * - `NULLCODE_SMOKE=1`: open the window minimized (as e2e does, so a check never takes focus), wait for the renderer ready signal, check the
 *   security posture and a few real bridge calls from inside the page, print one line and exit
 *   (0 ok, 1 failure). The startup model list fetch is skipped, so smoke runs stay offline.
 * - `NULLCODE_E2E=<keyless|turn|real>` with `NULLCODE_E2E_PROJECT=<folder>`: drive the window
 *   through a scenario (src/main/e2e.ts, run by scripts/e2e.ts), print one line and exit 0/1.
 *   Requires `NULLCODE_USER_DATA`, so it never runs on the real profile; offline like smoke mode.
 * - `NULLCODE_DEV=1`: set by scripts/dev.mjs; a `reload` line on stdin reloads the window.
 * - `NULLCODE_USER_DATA=<dir>`: development and test override of `app.getPath('userData')`.
 */
import { app, BrowserWindow, clipboard, ipcMain, nativeTheme, protocol, screen, session, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { KEY_OWNERS, PAGE_BG } from '../shared/api.ts';
import { errorMessage } from '../shared/errors.ts';
import { APP_ENTRY_URL, APP_SCHEME, IPC, type ReadyPayload } from '../shared/ipc.ts';
import { CONTENT_SECURITY_POLICY, isAppUrl, mimeType, resolveAppFile } from './security.ts';
import { startBackend, type Backend } from './backend.ts';
import { isBrowserContents } from './browser/service.ts';
import { DIALOG_SCHEME, isOpenableUrl } from '../shared/browser.ts';
import { E2E_TIMEOUT_MS, runE2e, type E2eScenario } from './e2e.ts';
import { dataPaths } from './paths.ts';
import { runSmokeChecks, SMOKE_TIMEOUT_MS, type AppFacts } from './smoke.ts';
import { loadWindowState, MIN_SIZE, restoreState, saveWindowState } from './window-state.ts';

/** Build output layout: out/main/index.js, out/preload/index.cjs, out/renderer/, out/icon.png. */
const OUT_DIR = path.resolve(import.meta.dirname, '..');
const RENDERER_DIR = path.join(OUT_DIR, 'renderer');
const PRELOAD_FILE = path.join(OUT_DIR, 'preload', 'index.cjs');
/** Window icon on Linux and Windows; macOS ignores it and shows the bundle's icns. */
const ICON_FILE = path.join(OUT_DIR, 'icon.png');

/** A self-check run (smoke or e2e): checks the live window, prints one status line and exits 0/1. */
interface CheckRun {
  label: 'smoke' | 'e2e';
  /** Whole-run limit, and what the failure line says when it passes. */
  deadlineMs: number;
  deadlineMessage: string;
  /** Echo renderer console errors after the ready signal too (smoke's CSP probe logs one on purpose). */
  echoErrorsAfterReady: boolean;
  /** Runs the checks after the renderer's ready signal; resolves with the summary. */
  run(contents: WebContents, payload: ReadyPayload): Promise<string>;
}

/** How this process runs, resolved once from the environment. */
interface RunMode {
  /** userData override; `wipe`: recreate it empty first. */
  userData: { dir: string; wipe: boolean } | null;
  /** Keep safeStorage off the login keychain (macOS), which would prompt the user. */
  mockKeychain: boolean;
  singleInstance: boolean;
  /** Quit when the last window closes even on macOS. */
  quitWithLastWindow: boolean;
  fetchCatalogAtStart: boolean;
  allowLoopbackHttp: boolean;
  /** Dev loop: a `reload` line on stdin reloads the window. */
  devReload: boolean;
  /** Answer of the folder dialog instead of the dialog (e2e: its project; a system dialog cannot be driven). */
  pickFolder: (() => Promise<string | null>) | null;
  /** Provider keys from the environment, e2e runs only (the app never reads keys from its environment). */
  fixedKeys: Record<string, string>;
  check: CheckRun | null;
}

const E2E_SCENARIOS: readonly E2eScenario[] = ['keyless', 'turn', 'real'];
const systemClipboard = { read: () => clipboard.readText(), write: (text: string) => clipboard.writeText(text) };

function appFacts(): AppFacts {
  return { name: app.getName(), version: app.getVersion(), platform: process.platform, versions: { electron: process.versions.electron, chrome: process.versions.chrome, node: process.versions.node } };
}

/** Resolves the run mode; exits on an invalid e2e configuration. */
function resolveRunMode(env: NodeJS.ProcessEnv): RunMode {
  const override = env['NULLCODE_USER_DATA'] ? { dir: path.resolve(env['NULLCODE_USER_DATA']), wipe: false } : null;
  const base = { mockKeychain: false, singleInstance: true, quitWithLastWindow: process.platform !== 'darwin', fetchCatalogAtStart: true, allowLoopbackHttp: false, devReload: env['NULLCODE_DEV'] === '1', pickFolder: null, fixedKeys: {} };
  const offlineCheck = { mockKeychain: process.platform === 'darwin', singleInstance: false, quitWithLastWindow: true, fetchCatalogAtStart: false };
  if (env['NULLCODE_E2E']) {
    const scenario = E2E_SCENARIOS.find((s) => s === env['NULLCODE_E2E']);
    const project = env['NULLCODE_E2E_PROJECT'] ?? '';
    if (!scenario || !override || !path.isAbsolute(project)) {
      console.error(`e2e: FAIL NULLCODE_E2E must be one of ${E2E_SCENARIOS.join(', ')}, with NULLCODE_USER_DATA and an absolute NULLCODE_E2E_PROJECT`);
      process.exit(1);
    }
    return {
      ...base,
      ...offlineCheck,
      userData: override,
      // The seeded catalog cache points a model at a local fake server.
      allowLoopbackHttp: true,
      pickFolder: async () => project,
      fixedKeys: Object.fromEntries(KEY_OWNERS.flatMap((p) => (env[p.env] ? [[p.env, env[p.env]!]] : []))),
      check: {
        label: 'e2e',
        deadlineMs: E2E_TIMEOUT_MS,
        deadlineMessage: `not finished after ${E2E_TIMEOUT_MS} ms`,
        echoErrorsAfterReady: true,
        run: (contents) => runE2e(contents, { scenario, project, clipboard: systemClipboard, log: (line) => console.log(line) }),
      },
    };
  }
  if (env['NULLCODE_SMOKE'] === '1') {
    return {
      ...base,
      ...offlineCheck,
      // Smoke runs must not touch the real profile.
      userData: override ?? { dir: path.join(os.tmpdir(), 'nullcode-smoke'), wipe: true },
      check: {
        label: 'smoke',
        deadlineMs: SMOKE_TIMEOUT_MS,
        deadlineMessage: `renderer not ready after ${SMOKE_TIMEOUT_MS} ms`,
        echoErrorsAfterReady: false,
        run: async (contents, payload) => runSmokeChecks(contents, payload, appFacts(), { keyConfigured: (await backend?.hasKey()) ?? false, clipboard: systemClipboard }),
      },
    };
  }
  return { ...base, userData: override, check: null };
}

const MODE = resolveRunMode(process.env);

if (MODE.userData) {
  if (MODE.userData.wipe) {
    // Chromium writes into userData until the process dies, so the previous run's directory is
    // wiped here instead of at exit.
    rmSync(MODE.userData.dir, { recursive: true, force: true });
    mkdirSync(MODE.userData.dir, { recursive: true });
  }
  app.setPath('userData', MODE.userData.dir);
}
// safeStorage would ask the user to allow access to "nullcode Safe Storage" (always for a
// re-signed package) and block the run.
if (MODE.mockKeychain) app.commandLine.appendSwitch('use-mock-keychain');
app.enableSandbox();
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  // Page dialogs of the built-in browser (src/shared/browser.ts); answered only in its session.
  { scheme: DIALOG_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true } },
]);

let mainWindow: BrowserWindow | null = null;
let backend: Backend | null = null;
/** Set once pi processes are stopped, so the deferred quit can proceed. */
let shutDown = false;
/** Set once the renderer signals ready; a smoke run then stops echoing renderer errors (its CSP probe logs one). */
let rendererReady = false;

/** Ends a check run with one status line, after stopping pi processes (`app.exit` skips before-quit). */
function finishCheck(check: CheckRun, ok: boolean, message: string): void {
  if (ok) console.log(`${check.label}: ok ${message}`);
  else console.error(`${check.label}: FAIL ${message}`);
  const stop = backend ? backend.shutdown() : Promise.resolve();
  void stop.finally(() => app.exit(ok ? 0 : 1));
}

/** Logs a failure; in a check run it is fatal. */
function reportFailure(message: string): void {
  if (MODE.check) finishCheck(MODE.check, false, message);
  else console.error(`nullcode: ${message}`);
}

/** Stops pi processes before quitting; the quit is deferred until they exited. */
function deferQuitUntilShutdown(): void {
  app.on('before-quit', (event) => {
    if (shutDown || !backend) return;
    event.preventDefault();
    void backend.shutdown().finally(() => {
      shutDown = true;
      // A macrotask, not this microtask: when Electron starts the quit from native code (SIGTERM,
      // SIGINT), microtasks run inside its before-quit dispatch, and a nested app.quit() there is
      // undone when the outer one records the prevented before-quit; the app then stays running.
      setImmediate(() => app.quit());
    });
  });
}

/** Throws unless the IPC message comes from the app's own top-level page. */
function assertTrustedSender(event: IpcMainEvent | IpcMainInvokeEvent): void {
  const frame = event.senderFrame;
  if (!frame || frame.parent !== null || !isAppUrl(frame.url)) {
    throw new Error(`IPC from untrusted sender ${frame?.url ?? '(gone)'}`);
  }
}

/** Validates the ready payload, which crosses the process boundary. */
function parseReadyPayload(value: unknown): ReadyPayload | null {
  if (typeof value !== 'object' || value === null) return null;
  const { heading, elapsedMs } = value as Record<string, unknown>;
  if (typeof heading !== 'string' || typeof elapsedMs !== 'number') return null;
  return { heading, elapsedMs };
}

function registerReady(): void {
  ipcMain.on(IPC.ready, (event, raw: unknown) => {
    try {
      assertTrustedSender(event);
    } catch (error) {
      reportFailure(errorMessage(error));
      return;
    }
    const payload = parseReadyPayload(raw);
    if (!payload) {
      reportFailure('renderer sent a malformed ready payload');
      return;
    }
    rendererReady = true;
    if (MODE.devReload) console.log(`[main] renderer ready in ${Math.round(payload.elapsedMs)} ms`);
    const check = MODE.check;
    if (!check) return;
    check.run(event.sender, payload).then(
      (summary) => finishCheck(check, true, summary),
      (error: unknown) => finishCheck(check, false, errorMessage(error)),
    );
  });
}

/** Serves the renderer build with the CSP header; anything outside it is a 404. */
function registerAppProtocol(): void {
  protocol.handle(APP_SCHEME, async (request) => {
    const file = resolveAppFile(request.url, RENDERER_DIR);
    if (!file) return new Response('Not found', { status: 404 });
    try {
      const body = await readFile(file);
      return new Response(body, {
        headers: {
          'Content-Type': mimeType(file),
          'Content-Security-Policy': CONTENT_SECURITY_POLICY,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      // Missing or unreadable file inside the renderer dir: answer like a static server.
      return new Response('Not found', { status: 404 });
    }
  });
}

/** Denies every permission request and check (camera, notifications, clipboard-read, ...). */
function lockDownSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  ses.setPermissionCheckHandler(() => false);
  ses.setDevicePermissionHandler(() => false);
  ses.on('will-download', (event) => event.preventDefault());
}

/**
 * Navigation policy for every web contents: stay on the app origin, no popups, no webviews. Pages
 * of the built-in browser (src/main/browser/service.ts) may go to http and https instead; their
 * popups become tabs there.
 */
function guardWebContents(): void {
  app.on('web-contents-created', (_event, contents) => {
    const allowed = isBrowserContents(contents) ? isOpenableUrl : isAppUrl;
    contents.on('will-navigate', (event, url) => {
      if (!allowed(url)) event.preventDefault();
    });
    contents.on('will-redirect', (event, url) => {
      if (!allowed(url)) event.preventDefault();
    });
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  });
}

const windowBackground = () => PAGE_BG[nativeTheme.shouldUseDarkColors ? 'dark' : 'light'];

function createWindow(): void {
  const stateFile = dataPaths(app.getPath('userData')).windowStateFile;
  const restored = restoreState(loadWindowState(stateFile), screen.getAllDisplays().map((d) => d.workArea));
  const win = new BrowserWindow({
    ...(restored ? restored.bounds : { width: 1280, height: 820 }),
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    title: 'nullcode',
    icon: ICON_FILE,
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: PRELOAD_FILE,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      navigateOnDragDrop: false,
      spellcheck: false,
      // Check runs keep the window minimized; unthrottled, it still renders and runs timers.
      backgroundThrottling: !MODE.check,
    },
  });
  mainWindow = win;
  const onTheme = () => { if (!win.isDestroyed()) win.setBackgroundColor(windowBackground()); };
  nativeTheme.on('updated', onTheme);
  win.once('closed', () => nativeTheme.off('updated', onTheme));
  win.once('ready-to-show', () => {
    // Smoke and e2e runs open minimized so they never take focus from whoever runs them.
    if (MODE.check) return win.minimize();
    if (!restored || restored.maximized) win.maximize();
    win.show();
    // A macOS app started from a terminal (pnpm start, pnpm dev) is not activated by show().
    if (process.platform === 'darwin') app.focus({ steal: true });
  });
  win.on('close', () => saveWindowState(stateFile, { bounds: win.getNormalBounds(), maximized: win.isMaximized() || win.isFullScreen() }));
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  const contents = win.webContents;
  contents.on('preload-error', (_event, file, error) => reportFailure(`preload ${file} failed: ${error.message}`));
  contents.on('render-process-gone', (_event, details) => reportFailure(`renderer gone: ${details.reason}`));
  contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) reportFailure(`load failed ${code} ${description} ${url}`);
  });
  const check = MODE.check;
  if (check) {
    contents.on('console-message', ({ level, message }) => {
      if (level === 'error' && (!rendererReady || check.echoErrorsAfterReady)) console.error(`renderer: ${message}`);
    });
  }
  void win.loadURL(APP_ENTRY_URL);
}

/** Dev loop: scripts/dev.mjs writes `reload` to stdin after a renderer rebuild. */
function listenForDevReload(): void {
  process.stdin.setEncoding('utf8');
  let buffered = '';
  process.stdin.on('data', (chunk: string) => {
    buffered += chunk;
    let newline: number;
    while ((newline = buffered.indexOf('\n')) >= 0) {
      const line = buffered.slice(0, newline).trim();
      buffered = buffered.slice(newline + 1);
      if (line === 'reload') mainWindow?.webContents.reloadIgnoringCache();
    }
  });
}

if (MODE.singleInstance && !app.requestSingleInstanceLock()) {
  // One instance per userData folder: a second launch only says so and exits.
  console.log(`nullcode: already running with this profile (${app.getPath('userData')}); not starting another instance`);
  // quit, not exit: the process ends normally, so the line above reaches a piped stdout.
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  guardWebContents();
  app.on('window-all-closed', () => {
    if (MODE.quitWithLastWindow) app.quit();
  });
  app.on('activate', () => {
    if (!mainWindow) createWindow();
  });
  deferQuitUntilShutdown();
  void app.whenReady().then(() => {
    lockDownSession();
    registerAppProtocol();
    // The About panel reads the bundle's Info.plist, which in checkout runs is Electron's own
    // (version 45.x); package.json's version is the app's.
    app.setAboutPanelOptions({ applicationName: 'nullcode', applicationVersion: app.getVersion(), version: app.getVersion() });
    registerReady();
    if (MODE.devReload) listenForDevReload();
    const check = MODE.check;
    if (check) setTimeout(() => finishCheck(check, false, check.deadlineMessage), check.deadlineMs).unref();
    // The window opens while the backend loads; bridge calls wait for it.
    backend = startBackend({ outDir: OUT_DIR, window: () => mainWindow, assertTrustedSender, fetchCatalogAtStart: MODE.fetchCatalogAtStart, allowLoopbackHttp: MODE.allowLoopbackHttp, pickFolder: MODE.pickFolder, fixedKeys: MODE.fixedKeys });
    backend.ready.catch((error: unknown) => reportFailure(`backend failed to start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`));
    createWindow();
  });
}
