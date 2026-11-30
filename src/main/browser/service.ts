/**
 * The built-in browser in the main process (src/shared/browser.ts): tabs of every session as
 * `WebContentsView`s in one in-memory Electron session, the view of the shown tab placed over the
 * panel's page area, the agent's tool calls, the panel's calls, and elements the user picked.
 *
 * - A tab not shown in the panel is not in the window; its page keeps working because its viewport
 *   is always set over CDP (src/main/browser/page.ts).
 * - Guest pages get no preload, Node or permissions, open no windows (a popup becomes a tab) and
 *   navigate only to http, https and about:blank; downloads are refused. The navigation policy of
 *   index.ts lets them leave the app origin only through `isBrowserContents`.
 * - Tabs belong to a session until it is deleted or the app quits; they outlive its pi process.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { nativeImage, session as electronSession, shell, WebContentsView, type BrowserWindow, type Session, type WebContents } from 'electron';
import { DEFAULT_EMULATION, EMPTY_BROWSER_STATE, isHistoryTarget, DIALOG_SCHEME, dialogScript, MAX_DIALOG_MESSAGE, emulatedViewport, fitDevice, isOpenableUrl, MAX_PICKED, normalizeAddress, type BrowserReply, type BrowserRequest, type BrowserState, type Emulation, type PickedElement, type Rect } from '../../shared/browser.ts';
import { elementBlock } from '../../shared/attachment-blocks.ts';
import { Emitter } from '../../shared/emitter.ts';
import { isRecord } from '../../shared/guards.ts';
import { AppFailure, errorMessage } from '../../shared/errors.ts';
import type { ImageContent } from '../../shared/pi-types.ts';
import { wrapUntrusted } from '../../shared/web.ts';
import { sessionDataDir } from '../session-paths.ts';
import { PageDriver, type ElementInfo, type Images } from './page.ts';
import { drawFrame } from './picture.ts';
import { describeEmulation, runTool, type ToolHost, type ToolTab } from './tools.ts';

/** Partition of the browser's Electron session; no `persist:` prefix, so nothing is written to disk. */
export const BROWSER_PARTITION = 'nullcode-browser';
/** Viewport of a responsive tab that has not been shown yet. */
const DEFAULT_FILL = { width: 1280, height: 800 };
const MAX_TABS_PER_SESSION = 20;

/** Picture work of the page drivers, with Electron's nativeImage. */
const IMAGES: Images = {
  picture(png, viewportWidth, { region, factor, frame }) {
    let img = nativeImage.createFromBuffer(png);
    const ratio = img.getSize().width / viewportWidth;
    const css = region ?? { x: 0, y: 0, width: viewportWidth, height: img.getSize().height / ratio };
    const size = { width: Math.max(1, Math.round(css.width * factor)), height: Math.max(1, Math.round(css.height * factor)) };
    if (!region && !frame && Math.abs(ratio - factor) < 1e-6) return png;
    if (region) {
      // Edges rounded separately, then kept inside the capture.
      const full = img.getSize();
      const x = Math.min(full.width - 1, Math.max(0, Math.round(css.x * ratio))), y = Math.min(full.height - 1, Math.max(0, Math.round(css.y * ratio)));
      const right = Math.min(full.width, Math.round((css.x + css.width) * ratio)), bottom = Math.min(full.height, Math.round((css.y + css.height) * ratio));
      img = img.crop({ x, y, width: Math.max(1, right - x), height: Math.max(1, bottom - y) });
    }
    if (img.getSize().width !== size.width) img = img.resize({ ...size, quality: 'best' });
    if (!frame) return img.toPNG();
    const bitmap = img.toBitmap();
    drawFrame(bitmap, img.getSize(), frame);
    return nativeImage.createFromBitmap(bitmap, img.getSize()).toPNG();
  },
};

/** Whether web contents belong to the built-in browser (index.ts applies their navigation policy). */
export function isBrowserContents(contents: WebContents): boolean {
  return contents.session === electronSession.fromPartition(BROWSER_PARTITION);
}

interface Tab extends ToolTab {
  /** Names the tab in its dialog requests (`DIALOG_SCHEME`). */
  dialogToken: string;
  view: WebContentsView;
  wc: WebContents;
  /** The window the view is in; null while it is not shown. */
  host: BrowserWindow | null;
  /** The last emulation applied, as a key, so a resize does not resend it. */
  applied: string;
  ready: Promise<void>;
}

interface SessionTabs {
  tabs: Tab[];
  active: string | null;
  agent: string | null;
  busy: number;
  picking: boolean;
}

interface Picked {
  sessionId: string;
  url: string;
  info: ElementInfo;
  /** PNG with the element's frame drawn in. */
  image: Buffer | null;
  /** Viewport, emulation, the element's box and the picture's frame, for the agent. */
  facts: string;
}

/** Events for the renderer. */
export interface BrowserEvents {
  state: { sessionId: string; state: BrowserState; agentOpened: boolean };
  picked: { sessionId: string; element: PickedElement };
}

/** The built-in browser. */
export class BrowserService extends Emitter<BrowserEvents> {
  readonly #window: () => BrowserWindow | null;
  readonly #sessionsDir: string;
  #ses: Session | null = null;
  #sessions = new Map<string, SessionTabs>();
  /** The session whose active tab is shown, and the panel's page area. */
  #shown: { sessionId: string; area: Rect } | null = null;
  /** The last page area, the viewport of responsive tabs that are not shown. */
  #fill = DEFAULT_FILL;
  #picked = new Map<string, Picked>();
  #tabSeq = 0;
  #pendingEmit = new Map<string, boolean>();

  constructor(options: { window: () => BrowserWindow | null; sessionsDir: string }) {
    super();
    this.#window = options.window;
    this.#sessionsDir = options.sessionsDir;
  }

  /** The browser's Electron session, locked down on first use. */
  get #session(): Session {
    if (this.#ses) return this.#ses;
    const ses = electronSession.fromPartition(BROWSER_PARTITION);
    ses.setPermissionRequestHandler((_c, _p, callback) => callback(false));
    ses.setPermissionCheckHandler(() => false);
    ses.setDevicePermissionHandler(() => false);
    ses.on('will-download', (event) => event.preventDefault());
    // A token is accepted only from its own tab: another tab that learned it cannot ask there.
    ses.webRequest.onBeforeRequest({ urls: [`${DIALOG_SCHEME}://*/*`] }, (details, callback) => {
      const tab = this.#dialogTab(details.url);
      callback({ cancel: !tab || tab.wc.isDestroyed() || tab.wc.id !== details.webContentsId });
    });
    ses.protocol.handle(DIALOG_SCHEME, (request) => this.#onDialog(request));
    this.#ses = ses;
    return ses;
  }

  // ---- tabs ----

  #of(sessionId: string): SessionTabs {
    let s = this.#sessions.get(sessionId);
    if (!s) this.#sessions.set(sessionId, (s = { tabs: [], active: null, agent: null, busy: 0, picking: false }));
    return s;
  }

  #idOf(s: SessionTabs): string | null {
    for (const [id, x] of this.#sessions) if (x === s) return id;
    return null;
  }

  #tab(sessionId: string, tabId: string): Tab {
    const tab = this.#sessions.get(sessionId)?.tabs.find((t) => t.id === tabId);
    if (!tab) throw new AppFailure('not-found', `no tab ${tabId}`);
    return tab;
  }

  async #newTab(sessionId: string, url: string | null): Promise<Tab> {
    const s = this.#of(sessionId);
    if (s.tabs.length >= MAX_TABS_PER_SESSION) throw new AppFailure('invalid-argument', `at most ${MAX_TABS_PER_SESSION} tabs per session; close one first`);
    const view = new WebContentsView({
      webPreferences: {
        session: this.#session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        navigateOnDragDrop: false,
        spellcheck: false,
        // A tab the agent works on is often not shown.
        backgroundThrottling: false,
        // Electron's system dialogs: the page's own are replaced (`dialogScript`).
        disableDialogs: true,
      },
    });
    const wc = view.webContents;
    const id = `tab${++this.#tabSeq}`;
    const page = new PageDriver({ send: (method, params) => wc.debugger.sendCommand(method, params) as Promise<never> }, IMAGES);
    const tab: Tab = {
      id, dialogToken: randomBytes(16).toString('hex'), view, wc, page, host: null, applied: '', emulation: { ...DEFAULT_EMULATION },
      url: () => (wc.isDestroyed() ? '' : wc.getURL()),
      title: () => (wc.isDestroyed() ? '' : wc.getTitle()),
      ready: Promise.resolve(),
    };
    // Handlers find the session by its tabs: an unsaved session may get a new id (`renameSession`).
    const owner = () => this.#idOf(s);
    const emit = () => {
      const id = owner();
      if (id) this.#emit(id);
    };
    page.onChange = emit;
    page.onPick = (nodeId) => {
      const sid = owner();
      if (sid) void this.#onPick(sid, tab, nodeId).catch((error: unknown) => console.error(`nullcode: picking failed: ${errorMessage(error)}`));
    };
    wc.setWindowOpenHandler(({ url: target }) => {
      const sid = owner();
      if (sid && isOpenableUrl(target)) void this.#newTab(sid, target).then((t) => this.#select(sid, t.id, s.agent === id)).catch(() => {});
      return { action: 'deny' };
    });
    wc.on('before-input-event', (event, input) => {
      const sid = owner();
      if (input.type !== 'keyDown' || !sid) return;
      const mod = process.platform === 'darwin' ? input.meta : input.control;
      if (mod && input.shift && input.key.toLowerCase() === 's') {
        event.preventDefault();
        void this.pick(sid, !s.picking).catch(() => {});
      } else if (input.key === 'Escape' && s.picking) {
        event.preventDefault();
        void this.pick(sid, false).catch(() => {});
      }
    });
    for (const name of ['did-start-loading', 'did-stop-loading', 'page-title-updated', 'did-navigate', 'did-navigate-in-page', 'render-process-gone'] as const) {
      wc.on(name as 'did-start-loading', emit);
    }
    s.tabs.push(tab);
    tab.ready = (async () => {
      // CDP domains can be enabled only once the page has loaded something.
      await wc.loadURL('about:blank');
      wc.debugger.attach('1.3');
      wc.debugger.on('message', (_event, method, params) => page.onEvent(method, params as Record<string, unknown>));
      await page.setup(dialogScript(tab.dialogToken));
      await this.#apply(sessionId, tab);
    })();
    try {
      await tab.ready;
    } catch (error) {
      this.#remove(sessionId, id);
      throw error;
    }
    if (url) void page.navigate(url).catch(() => {});
    this.#emit(sessionId);
    return tab;
  }

  #remove(sessionId: string, tabId: string): void {
    const s = this.#sessions.get(sessionId);
    const tab = s?.tabs.find((t) => t.id === tabId);
    if (!s || !tab) return;
    this.#detach(tab);
    tab.page.dismissDialog();
    if (!tab.wc.isDestroyed()) tab.wc.close();
    const at = s.tabs.indexOf(tab);
    s.tabs.splice(at, 1);
    if (s.agent === tabId) s.agent = null;
    if (s.active === tabId) s.active = s.tabs[Math.min(at, s.tabs.length - 1)]?.id ?? null;
    if (!s.tabs.length) s.picking = false;
    this.#layout();
    this.#emit(sessionId);
  }

  #select(sessionId: string, tabId: string, agent: boolean): void {
    const s = this.#of(sessionId);
    this.#tab(sessionId, tabId);
    if (s.picking && s.active !== tabId) void this.pick(sessionId, false).catch(() => {});
    s.active = tabId;
    if (agent) s.agent = tabId;
    this.#layout();
    this.#emit(sessionId);
  }

  /** The tab a dialog URL names, if any. */
  #dialogTab(url: string): Tab | undefined {
    let path = '';
    try {
      path = new URL(url).pathname;
    } catch {
      return undefined;
    }
    const token = /^\/([0-9a-f]{32})(\/dismissed)?$/.exec(path)?.[1];
    if (!token) return undefined;
    for (const s of this.#sessions.values()) {
      const tab = s.tabs.find((t) => t.dialogToken === token);
      if (tab) return tab;
    }
    return undefined;
  }

  /** A page's `alert`, `confirm` or `prompt`: held until answered (`DIALOG_SCHEME`). */
  async #onDialog(request: Request): Promise<Response> {
    // The asking frame's origin may differ from the tab's (an iframe): the answer is only for it.
    const origin = request.headers.get('origin') ?? '';
    const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'access-control-allow-origin': origin && origin !== 'null' ? origin : '*' } });
    const tab = this.#dialogTab(request.url);
    const dismissed = request.url.endsWith('/dismissed');
    let body: unknown = null;
    try {
      body = JSON.parse(await request.text());
    } catch {
      body = null;
    }
    const b = isRecord(body) ? body : {};
    const type = b['type'] === 'confirm' || b['type'] === 'prompt' ? b['type'] : 'alert';
    if (!tab || request.method !== 'POST') return json({ accept: false, text: '' });
    const text = (v: unknown) => String(v ?? '').slice(0, MAX_DIALOG_MESSAGE);
    if (dismissed) {
      tab.page.note(`the page's ${type} ${JSON.stringify(text(b['message']).slice(0, 500))} was dismissed at once: its Permissions-Policy forbids synchronous requests, which nullcode's page dialogs wait with`);
      return json({ ok: true });
    }
    return json(await tab.page.openDialog({ type, origin: origin === 'null' ? '' : origin.slice(0, 300), message: text(b['message']), defaultPrompt: text(b['defaultPrompt']) }));
  }

  // ---- views ----

  #detach(tab: Tab): void {
    const host = tab.host;
    if (!host) return;
    tab.host = null;
    if (!host.isDestroyed()) host.contentView.removeChildView(tab.view);
  }

  /** Puts the shown tab over the panel and takes every other view out of the window. */
  #layout(): void {
    const shown = this.#shown;
    const s = shown ? this.#sessions.get(shown.sessionId) : undefined;
    const visible = shown && s?.active ? s.tabs.find((t) => t.id === s.active) : undefined;
    for (const [sessionId, st] of this.#sessions) {
      for (const tab of st.tabs) {
        // A tab leaving the panel keeps the viewport it had there; hidden tabs are not touched again.
        if (tab !== visible && tab.host) {
          this.#detach(tab);
          void this.#apply(sessionId, tab).catch(() => {});
        }
      }
    }
    if (!visible || !shown) return;
    const win = this.#window();
    if (!win || win.isDestroyed()) return;
    const vp = emulatedViewport(visible.emulation);
    const bounds = vp ? fitDevice(shown.area, vp) : shown.area;
    visible.view.setBounds({ x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.max(1, Math.round(bounds.width)), height: Math.max(1, Math.round(bounds.height)) });
    // A window closed and opened again (macOS) is another window: the view moves there.
    if (visible.host !== win) {
      this.#detach(visible);
      win.contentView.addChildView(visible.view);
      visible.host = win;
    }
    void this.#apply(shown.sessionId, visible).catch(() => {});
  }

  /** Sends a tab's emulation and viewport over CDP when they changed. */
  async #apply(sessionId: string, tab: Tab): Promise<void> {
    if (tab.wc.isDestroyed()) return;
    const shown = this.#shown?.sessionId === sessionId && tab.host ? this.#shown.area : null;
    const fill = shown ? { width: shown.width, height: shown.height } : this.#fill;
    const vp = emulatedViewport(tab.emulation);
    const scale = vp && shown ? fitDevice(shown, vp).scale : 1;
    const key = JSON.stringify([tab.emulation, vp ? null : fill, scale]);
    if (key === tab.applied) return;
    tab.applied = key;
    try {
      await tab.page.emulate(tab.emulation, fill, scale);
    } catch (error) {
      tab.applied = '';
      throw error;
    }
  }

  /**
   * The panel's page area for a session, or null when no browser page is shown.
   * @param sessionId Session of the panel; null hides every view.
   * @param area Page area in window coordinates; null hides every view.
   */
  setView(sessionId: string | null, area: Rect | null): void {
    // The renderer measures CSS pixels; views are placed in window points, which differ by its zoom.
    const win = this.#window();
    const zoom = win && !win.isDestroyed() ? win.webContents.getZoomFactor() : 1;
    const points = area && { x: Math.round(area.x * zoom), y: Math.round(area.y * zoom), width: Math.round(area.width * zoom), height: Math.round(area.height * zoom) };
    this.#shown = sessionId && points && points.width > 0 && points.height > 0 ? { sessionId, area: points } : null;
    if (this.#shown) this.#fill = { width: this.#shown.area.width, height: this.#shown.area.height };
    this.#layout();
  }

  // ---- state ----

  state(sessionId: string): BrowserState {
    const s = this.#sessions.get(sessionId);
    if (!s) return { ...EMPTY_BROWSER_STATE, emulation: { ...DEFAULT_EMULATION } };
    const active = s.tabs.find((t) => t.id === s.active);
    return {
      tabs: s.tabs.map((t) => ({
        id: t.id,
        url: t.url(),
        title: t.title(),
        loading: !t.wc.isDestroyed() && t.wc.isLoading(),
        canGoBack: !t.wc.isDestroyed() && t.wc.navigationHistory.canGoBack(),
        canGoForward: !t.wc.isDestroyed() && t.wc.navigationHistory.canGoForward(),
      })),
      activeTabId: s.active,
      agentTabId: s.agent,
      agentBusy: s.busy > 0,
      emulation: active?.emulation ?? { ...DEFAULT_EMULATION },
      mocks: active?.page.mocks ?? [],
      dialog: active?.page.dialog ?? null,
      picking: s.picking,
    };
  }

  /** Sends a session's state once per tick. */
  #emit(sessionId: string, agentOpened = false): void {
    const pending = this.#pendingEmit.get(sessionId);
    this.#pendingEmit.set(sessionId, (pending ?? false) || agentOpened);
    if (pending !== undefined) return;
    setImmediate(() => {
      const opened = this.#pendingEmit.get(sessionId) ?? false;
      this.#pendingEmit.delete(sessionId);
      if (this.#sessions.has(sessionId)) this.emit('state', { sessionId, state: this.state(sessionId), agentOpened: opened });
    });
  }

  // ---- agent ----

  /**
   * Runs a tool call of a session's agent.
   * @returns The reply; failures become `{ ok: false }`.
   */
  async handle(sessionId: string, request: BrowserRequest): Promise<BrowserReply> {
    const s = this.#of(sessionId);
    s.busy++;
    this.#emit(sessionId);
    try {
      return await runTool(this.#host(sessionId), request.tool, request.args, request.images);
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    } finally {
      s.busy--;
      this.#emit(sessionId);
    }
  }

  #host(sessionId: string): ToolHost {
    const s = this.#of(sessionId);
    return {
      agentTab: async (create) => {
        const own = s.tabs.find((t) => t.id === s.agent);
        if (own) {
          await own.ready;
          return own;
        }
        if (!create) throw new Error('no page is open; call browser_navigate first');
        const tab = await this.#newTab(sessionId, null);
        s.agent = tab.id;
        // The panel follows the agent unless the user looks at another tab of this session.
        if (!s.active || !s.tabs.some((t) => t.id === s.active && t.id !== tab.id && t.url() !== 'about:blank')) s.active = tab.id;
        this.#layout();
        this.#emit(sessionId, true);
        return tab;
      },
      tabs: () => s.tabs.map((t) => ({ ...t, agent: t.id === s.agent, shown: this.#shown?.sessionId === sessionId && t.id === s.active })),
      newTab: async (url) => {
        const tab = await this.#newTab(sessionId, url);
        this.#select(sessionId, tab.id, true);
        this.#emit(sessionId, true);
        return tab;
      },
      selectTab: (id) => {
        this.#select(sessionId, id, true);
        return this.#tab(sessionId, id);
      },
      closeTab: (id) => {
        this.#tab(sessionId, id);
        this.#remove(sessionId, id);
      },
      emulate: async (tab, e) => {
        await this.#setEmulation(sessionId, tab as Tab, e);
      },
      writeImage: async (data, mimeType) => {
        const dir = path.join(sessionDataDir(this.#sessionsDir, sessionId), 'browser');
        await mkdir(dir, { recursive: true });
        const file = path.join(dir, `${randomBytes(8).toString('hex')}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`);
        await writeFile(file, data);
        return file;
      },
      cookies: {
        list: (filter) => this.#session.cookies.get(filter),
        set: (cookie) => this.#session.cookies.set(cookie),
        remove: (url, name) => this.#session.cookies.remove(url, name),
        clear: () => this.#session.clearStorageData({ storages: ['cookies'] }),
      },
    };
  }

  async #setEmulation(sessionId: string, tab: Tab, e: Emulation): Promise<void> {
    tab.emulation = e;
    await tab.ready;
    if (tab.host) this.#layout();
    await this.#apply(sessionId, tab);
    this.#emit(sessionId);
  }

  // ---- panel ----

  /** A tab the user opens; it is shown, not given to the agent. */
  async openTab(sessionId: string, address: string | null): Promise<BrowserState> {
    const url = address ? this.#address(address) : null;
    const tab = await this.#newTab(sessionId, url);
    this.#select(sessionId, tab.id, false);
    return this.state(sessionId);
  }

  closeTab(sessionId: string, tabId: string): BrowserState {
    this.#tab(sessionId, tabId);
    this.#remove(sessionId, tabId);
    return this.state(sessionId);
  }

  selectTab(sessionId: string, tabId: string): BrowserState {
    this.#select(sessionId, tabId, false);
    return this.state(sessionId);
  }

  #address(address: string): string {
    const url = normalizeAddress(address);
    if (!url) throw new AppFailure('invalid-argument', 'not a web address');
    return url;
  }

  /** The address bar and the back, forward, reload and stop buttons. */
  navigate(sessionId: string, tabId: string, target: string): BrowserState {
    const tab = this.#tab(sessionId, tabId);
    if (target === 'stop') tab.wc.stop();
    else {
      const go = isHistoryTarget(target) ? target : this.#address(target);
      // The panel does not wait for the load; the tab state follows it.
      void tab.ready.then(() => tab.page.navigate(go)).catch(() => {});
    }
    return this.state(sessionId);
  }

  async emulate(sessionId: string, tabId: string, e: Emulation): Promise<BrowserState> {
    await this.#setEmulation(sessionId, this.#tab(sessionId, tabId), e);
    return this.state(sessionId);
  }

  /** Turns element picking on (for the shown tab) or off. */
  async pick(sessionId: string, on: boolean): Promise<BrowserState> {
    const s = this.#of(sessionId);
    const active = s.tabs.find((t) => t.id === s.active);
    await Promise.all(s.tabs.filter((tab) => tab !== active || !on).map((tab) => tab.page.setPicking(false).catch(() => {})));
    if (on && !active) throw new AppFailure('invalid-argument', 'open a page first');
    if (on && active) {
      await active.ready;
      await active.page.setPicking(true);
      active.wc.focus();
    }
    s.picking = on && !!active;
    this.#emit(sessionId);
    return this.state(sessionId);
  }

  async answerDialog(sessionId: string, tabId: string, accept: boolean, text?: string): Promise<BrowserState> {
    await this.#tab(sessionId, tabId).page.answerDialog(accept, text);
    return this.state(sessionId);
  }

  async removeMocks(sessionId: string, tabId: string, pattern?: string): Promise<BrowserState> {
    const tab = this.#tab(sessionId, tabId);
    await tab.page.setMocks(pattern ? tab.page.mocks.filter((m) => m.pattern !== pattern) : []);
    return this.state(sessionId);
  }

  /** Opens the tab's page in the system browser. */
  async openExternal(sessionId: string, tabId: string): Promise<void> {
    const url = this.#tab(sessionId, tabId).url();
    if (!isOpenableUrl(url) || url === 'about:blank') throw new AppFailure('invalid-argument', 'the tab shows no web page');
    await shell.openExternal(url);
  }

  /** Chromium's developer tools for the tab, in their own window. */
  devtools(sessionId: string, tabId: string): void {
    this.#tab(sessionId, tabId).wc.openDevTools({ mode: 'detach' });
  }

  /** Deletes cookies, cache and storage of every tab, and reloads the open pages. */
  async clearData(): Promise<void> {
    await Promise.all([this.#session.clearStorageData(), this.#session.clearCache(), this.#session.clearAuthCache()]);
    for (const s of this.#sessions.values()) for (const tab of s.tabs) if (!tab.wc.isDestroyed() && tab.url() !== 'about:blank') tab.wc.reload();
  }

  // ---- picked elements ----

  async #onPick(sessionId: string, tab: Tab, backendNodeId: number): Promise<void> {
    const { info, image, facts } = await tab.page.pickInfo(backendNodeId);
    const token = randomUUID();
    const url = tab.url();
    this.#picked.set(token, { sessionId, url, info, image, facts: `${describeEmulation(tab.emulation)}\n${facts}` });
    while (this.#picked.size > MAX_PICKED) this.#picked.delete(this.#picked.keys().next().value!);
    this.emit('picked', { sessionId, element: { token, label: info.label, url } });
  }

  discardElement(token: string): void {
    this.#picked.delete(token);
  }

  /**
   * The prompt block and picture of a picked element (src/shared/attachment-blocks.ts); the
   * element is forgotten. What the user says about it is the message's own text.
   */
  takeElement(token: string): { block: string; image: ImageContent | null } {
    const p = this.#picked.get(token);
    if (!p) throw new AppFailure('not-found', 'the picked element expired; pick it again');
    this.#picked.delete(token);
    const i = p.info;
    const page = [
      `selector: ${i.selector}`,
      i.text ? `text: ${i.text}` : '',
      i.components.length ? `React components: ${i.components.join(' › ')}${i.source ? ` (${i.source})` : ''}` : '',
      `styles: ${Object.entries(i.styles).map(([k, v]) => `${k}: ${v}`).join('; ')}`,
      `siblings (in order): ${i.siblings.join(', ')}`,
      'html:',
      i.html,
    ].filter(Boolean).join('\n')
      // The page's text must not end the block (INLINE_BLOCKS takes the first closing tag).
      .replace(/<\/element/gi, '<\\/element');
    const body = `An element the user picked in the built-in browser${p.image ? '; a picture of it is attached' : ''}.\n${p.facts}\n${wrapUntrusted(page)}`;
    return {
      block: elementBlock(i.label, p.url, body, !!p.image),
      image: p.image ? { type: 'image', mimeType: 'image/png', data: p.image.toString('base64') } : null,
    };
  }

  // ---- sessions ----

  /** Closes the tabs of deleted sessions. */
  closeSessions(sessionIds: readonly string[]): void {
    for (const id of sessionIds) {
      const s = this.#sessions.get(id);
      if (!s) continue;
      for (const tab of [...s.tabs]) this.#remove(id, tab.id);
      this.#sessions.delete(id);
      if (this.#shown?.sessionId === id) this.#shown = null;
      for (const [token, p] of this.#picked) if (p.sessionId === id) this.#picked.delete(token);
    }
  }

  /** A session re-created under a new id (an unsaved session restarted) keeps its tabs. */
  renameSession(previousId: string, sessionId: string): void {
    const s = this.#sessions.get(previousId);
    if (!s || this.#sessions.has(sessionId)) return;
    this.#sessions.delete(previousId);
    this.#sessions.set(sessionId, s);
    if (this.#shown?.sessionId === previousId) this.#shown = { ...this.#shown, sessionId };
    for (const p of this.#picked.values()) if (p.sessionId === previousId) p.sessionId = sessionId;
    this.#emit(sessionId);
  }

  /** Closes every tab (app quit). */
  shutdown(): void {
    this.closeSessions([...this.#sessions.keys()]);
  }
}
