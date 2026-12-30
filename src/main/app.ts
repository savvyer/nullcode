/** The main process; its entry picks the run mode (scripts/build.mjs `test`). */
import { app, BrowserWindow, ipcMain, Menu, nativeTheme, protocol, screen, session, systemPreferences, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { PAGE_BG, PAGE_FG } from '../shared/api.ts';
import { errorMessage } from '../shared/errors.ts';
import { APP_ENTRY_URL, APP_SCHEME, IPC, type ReadyPayload } from '../shared/ipc.ts';
import { CONTENT_SECURITY_POLICY, isAppUrl, mimeType, resolveAppFile } from './security.ts';
import { startBackend, type Backend } from './backend.ts';
import { isBrowserContents } from './browser/service.ts';
import { DIALOG_SCHEME, isOpenableUrl } from '../shared/browser.ts';
import { dataPaths } from './paths.ts';
import type { ReleaseSource } from './updates.ts';
import { loadWindowState, MIN_SIZE, restoreState, saveWindowState } from './window-state.ts';
import { HARDENED_PREFERENCES, lockDownSession } from './web-security.ts';

/** Build output layout: out/main/index.js, out/preload/index.cjs, out/renderer/, out/icon.png. */
export const OUT_DIR = path.resolve(import.meta.dirname, '..');
const RENDERER_DIR = path.join(OUT_DIR, 'renderer');
const PRELOAD_FILE = path.join(OUT_DIR, 'preload', 'index.cjs');
/** Window icon on Linux and Windows; macOS ignores it and shows the bundle's icns. */
const ICON_FILE = path.join(OUT_DIR, 'icon.png');

export interface CheckRun {
  label: string;
  /** Whole-run limit, and what the failure line says when it passes. */
  deadlineMs: number;
  deadlineMessage: string;
  /** Echo renderer console errors after the ready signal too (smoke's CSP probe logs one on purpose). */
  echoErrorsAfterReady: boolean;
  /** Runs the checks after the renderer's ready signal; resolves with the summary. */
  run(contents: WebContents, payload: ReadyPayload, backend: Backend | null): Promise<string>;
}

export interface RunMode {
  /** userData override; `wipe`: recreate it empty first. */
  userData: { dir: string; wipe: boolean } | null;
  /** Keep safeStorage off the login keychain (macOS), which would prompt the user. */
  mockKeychain: boolean;
  singleInstance: boolean;
  /** Work without a window on the screen, so whoever runs it is not disturbed: tests, and `NULLCODE_BACKGROUND=1`. */
  background: boolean;
  /** Quit when the last window closes even on macOS. */
  quitWithLastWindow: boolean;
  fetchCatalogAtStart: boolean;
  /** Take over the user's login shell environment (src/main/shell-env.ts); test runs read no machine config. */
  shellEnv: boolean;
  allowLoopbackHttp: boolean;
  devReload: boolean;
  /** Answer of the folder dialog instead of the dialog (e2e: its project; a system dialog cannot be driven). */
  pickFolder: (() => Promise<string | null>) | null;
  /** Provider keys from the environment, e2e runs only (the app never reads keys from its environment). */
  fixedKeys: Record<string, string>;
  /** Test builds: a local release instead of GitHub's. */
  releases: ReleaseSource | null;
  check: CheckRun | null;
}

/**
 * - `NULLCODE_DEV=1`: set by scripts/dev.mjs; a `reload` line on stdin reloads the window.
 * - `NULLCODE_BACKGROUND=1`: no window on the screen, for driving the app over a debugging port.
 * - `NULLCODE_USER_DATA=<dir>`: development and test override of `app.getPath('userData')`.
 */
export function defaultMode(env: NodeJS.ProcessEnv): RunMode {
  return {
    userData: env['NULLCODE_USER_DATA'] ? { dir: path.resolve(env['NULLCODE_USER_DATA']), wipe: false } : null,
    mockKeychain: false,
    singleInstance: true,
    background: env['NULLCODE_BACKGROUND'] === '1',
    quitWithLastWindow: process.platform !== 'darwin',
    fetchCatalogAtStart: true,
    shellEnv: true,
    allowLoopbackHttp: false,
    devReload: env['NULLCODE_DEV'] === '1',
    pickFolder: null,
    fixedKeys: {},
    releases: null,
    check: null,
  };
}

let MODE: RunMode;
let mainWindow: BrowserWindow | null = null;
let backend: Backend | null = null;
/** Set once pi processes are stopped, so the deferred quit can proceed. */
let shutDown = false;
/** Set once the renderer signals ready; a smoke run then stops echoing renderer errors (its CSP probe logs one). */
let rendererReady = false;

/** Stops pi processes first: `app.exit` skips before-quit. */
function finishCheck(check: CheckRun, ok: boolean, message: string): void {
  if (ok) console.log(`${check.label}: ok ${message}`);
  else console.error(`${check.label}: FAIL ${message}`);
  const stop = backend ? backend.shutdown() : Promise.resolve();
  void stop.finally(() => app.exit(ok ? 0 : 1));
}

function reportFailure(message: string): void {
  if (MODE.check) finishCheck(MODE.check, false, message);
  else console.error(`nullcode: ${message}`);
}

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
    check.run(event.sender, payload, backend).then(
      (summary) => finishCheck(check, true, summary),
      (error: unknown) => finishCheck(check, false, errorMessage(error)),
    );
  });
}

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

const shownTheme = () => (nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
const windowBackground = () => PAGE_BG[shownTheme()];

/** The window buttons on Windows and Linux: over the page's header, one pixel short of its bottom line (--head). */
const buttonsOverlay = () => ({ color: '#00000000', symbolColor: PAGE_FG[shownTheme()], height: 41 });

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
    // No title bar: the page's own headers take its place, and the overlay tells the page where the
    // system's window buttons are (styles.css, `--lights` and `--btns`).
    titleBarStyle: 'hidden',
    titleBarOverlay: process.platform === 'darwin' || buttonsOverlay(),
    trafficLightPosition: { x: 18, y: 14 },
    webPreferences: {
      ...HARDENED_PREFERENCES,
      preload: PRELOAD_FILE,
      // The built-in browser's tabs keep theirs: inspecting a page is one of its features.
      devTools: !app.isPackaged,
      // Unthrottled, a window that is not on the screen still renders and runs timers.
      backgroundThrottling: !MODE.background,
    },
  });
  mainWindow = win;
  const onTheme = () => {
    if (win.isDestroyed()) return;
    win.setBackgroundColor(windowBackground());
    if (process.platform !== 'darwin') win.setTitleBarOverlay(buttonsOverlay());
  };
  nativeTheme.on('updated', onTheme);
  win.once('closed', () => nativeTheme.off('updated', onTheme));
  win.once('ready-to-show', () => {
    if (MODE.background) {
      // macOS shows a window on its way into the Dock; there it simply stays hidden.
      if (process.platform !== 'darwin') win.minimize();
      return;
    }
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

/**
 * A packaged app has no reload, DevTools, zoom or View menu; development keeps Electron's default
 * menu for them. macOS keeps the app, Edit and Window menus: without the Edit menu's roles, Cmd+C,
 * Cmd+V and the like do nothing there. Windows and Linux edit text without a menu.
 */
function installMenu(): void {
  if (!app.isPackaged) return;
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null);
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

export function startApp(mode: RunMode): void {
  MODE = mode;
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
  // Without a Dock icon, and never the active app.
  if (MODE.background && process.platform === 'darwin') app.setActivationPolicy('accessory');
  app.enableSandbox();
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true } },
    // Page dialogs of the built-in browser (src/shared/browser.ts); answered only in its session.
    { scheme: DIALOG_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, bypassCSP: true } },
  ]);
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
      lockDownSession(session.defaultSession, {
        pageUrl: isAppUrl,
        // macOS gives an app it has not asked about silence, not an error.
        askSystem: async () => process.platform !== 'darwin' || MODE.background || systemPreferences.askForMediaAccess('microphone'),
      });
      registerAppProtocol();
      // The About panel reads the bundle's Info.plist, which in checkout runs is Electron's own
      // (version 45.x); package.json's version is the app's.
      app.setAboutPanelOptions({ applicationName: 'nullcode', applicationVersion: app.getVersion(), version: app.getVersion() });
      registerReady();
      installMenu();
      if (MODE.devReload) listenForDevReload();
      const check = MODE.check;
      if (check) setTimeout(() => finishCheck(check, false, check.deadlineMessage), check.deadlineMs).unref();
      // The window opens while the backend loads; bridge calls wait for it.
      backend = startBackend({ outDir: OUT_DIR, window: () => mainWindow, assertTrustedSender, fetchCatalogAtStart: MODE.fetchCatalogAtStart, shellEnv: MODE.shellEnv, allowLoopbackHttp: MODE.allowLoopbackHttp, pickFolder: MODE.pickFolder, fixedKeys: MODE.fixedKeys, releases: MODE.releases });
      backend.ready.catch((error: unknown) => reportFailure(`backend failed to start: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`));
      createWindow();
    });
  }
}
