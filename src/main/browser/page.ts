/**
 * One page of the built-in browser driven over CDP: what the `browser` tool's actions do inside a tab.
 * It knows nothing about Electron: `Cdp` sends commands (`webContents.debugger` in the app) and
 * the owner passes every CDP event to `onEvent`.
 *
 * Verified against Electron 45 (Chromium's CDP 1.3):
 * - A page renders, lays out and takes input only with an explicit viewport while its view is not
 *   in the window, so `emulate` always sets `Emulation.setDeviceMetricsOverride`; with the window
 *   minimized it takes input only with focus emulation on.
 * - With an emulation `scale`, input coordinates are CSS pixels times the scale.
 * - With touch emulation, mouse events do not click: taps are touch events.
 * - Page dialogs are not Electron's (src/shared/browser.ts `DIALOG_SCHEME`): the owner calls
 *   `openDialog` while the page waits. An input event or evaluation that opens one does not
 *   complete until it is answered, so actions race it.
 * - DevTools of a tab and this driver work side by side (both are CDP clients).
 * - `Page.captureScreenshot` with a `clip` has Chromium rebuild the view's surface for the picture
 *   (the shown tab flickers: it draws only the clipped part for a moment), and with
 *   `captureBeyondViewport` it also lays the page out again. So pictures of the viewport and of
 *   elements are the whole viewport as it is, cut and scaled by the owner (`Images`); only a
 *   full-page picture uses a clip.
 * - `Page.captureScreenshot` pending when the page's own frame commits a navigation is never
 *   answered (shown tab or not, with a clip or without), and one sent in that instant fails with
 *   "Not attached to an active page"; sent after the commit it works. So pictures go through
 *   `#steady`.
 */
import { DIALOG_SCHEME, emulatedViewport, NETWORK_CONDITIONS, parseKey, urlPattern, type Emulation, type MockRule, type PageDialog, type Rect } from '../../shared/browser.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../../shared/errors.ts';
import { isRecord } from '../../shared/guards.ts';
import { wrapUntrusted } from '../../shared/web.ts';
import { planPicture, quadsBox } from './picture.ts';
import { formatSnapshot, isRef, parseRef, refOf, type AxNode } from './snapshot.ts';

/** Picture work the driver leaves to its owner (Electron's nativeImage in the app). */
export interface Images {
  /**
   * One decode and one encode; returns the capture itself when there is nothing to do. `png` is
   * the whole viewport at device resolution (its scale follows from `viewportWidth`, CSS pixels),
   * `region` is in viewport CSS pixels, `factor` is image pixels per CSS pixel of the result, and
   * `frame` (`drawFrame`, picture.ts) is in image pixels of the result.
   */
  picture(png: Buffer, viewportWidth: number, options: { region?: Rect; factor: number; frame?: Rect }): Buffer;
}

/** `Page.getLayoutMetrics`, as far as it is used. */
interface LayoutMetrics {
  cssVisualViewport: { pageX: number; pageY: number; clientWidth: number; clientHeight: number };
  cssContentSize: { width: number; height: number };
}

export interface Cdp {
  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
}

/** Console entries and requests kept per page (oldest dropped). */
const MAX_CONSOLE = 1000;
const MAX_REQUESTS = 1000;
const MAX_ENTRY_CHARS = 2000;
const MAX_BODY_CHARS = 20_000;
const MAX_EVAL_CHARS = 20_000;
/** Navigation and load waits. */
const LOAD_TIMEOUT_MS = 30_000;
/** After an action: how long a navigation it started may take to begin. */
const SETTLE_MS = 300;
/** A picture takes well under a second; past this the page will not give one. */
const PICTURE_TIMEOUT_MS = 20_000;
/** A picture caught by a navigation is taken once more: with the waits for the load, more would pass the extension's limit for a call. */
const PICTURE_ATTEMPTS = 2;
/** Longest full-page screenshot (CSS pixels). */
const MAX_SHOT_HEIGHT = 10_000;
const STATIC_TYPES = new Set(['Image', 'Font', 'Stylesheet', 'Script', 'Media', 'Manifest', 'TextTrack']);

interface ConsoleEntry { level: 'log' | 'info' | 'warning' | 'error' | 'debug'; text: string }

interface RequestEntry {
  id: string;
  requestId: string;
  /** Frame that sent it (`documentStatus` looks for the page's own document). */
  frameId: string;
  method: string;
  url: string;
  type: string;
  status: number | null;
  failure: string | null;
  mimeType: string;
  requestHeaders: Record<string, string>;
  responseHeaders: Record<string, string>;
  finished: boolean;
}

/** What Chromium sends of an object with a console message. */
interface ObjectPreview {
  type?: string;
  subtype?: string;
  description?: string;
  overflow?: boolean;
  properties?: Array<{ name: string; type?: string; value?: string; valuePreview?: ObjectPreview }>;
  entries?: Array<{ key?: ObjectPreview; value: ObjectPreview }>;
}
interface RemoteObject { type?: string; subtype?: string; value?: unknown; description?: string; unserializableValue?: string; objectId?: string; preview?: ObjectPreview }
interface ExceptionDetails { text?: string; exception?: RemoteObject; url?: string; lineNumber?: number }
interface Evaluated { result: RemoteObject; exceptionDetails?: ExceptionDetails }

export interface ElementInfo {
  label: string;
  selector: string;
  /** Its visible text, whitespace collapsed (cut at 500 characters). */
  text: string;
  html: string;
  /** Its parent's children as `tag.class` (the element marked), at most 15. */
  siblings: string[];
  styles: Record<string, string>;
  components: string[];
  source: string | null;
}

export interface PickedInfo {
  info: ElementInfo;
  /** PNG of the whole viewport with the element framed, or null when it could not be taken. */
  image: Buffer | null;
  /** Facts for the agent: viewport, scroll, the element's box, what lies past the viewport. */
  facts: string;
}

/** Collects what nullcode tells the agent about an element; runs in the page with `this` = the element. */
const ELEMENT_INFO = `function () {
  const el = this;
  const esc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s);
  const label = el.tagName.toLowerCase() + (el.id ? '#' + el.id : '') + [...el.classList].slice(0, 3).map((c) => '.' + c).join('');
  const parts = [];
  for (let n = el; n && n.nodeType === 1 && n !== document.documentElement; n = n.parentElement) {
    if (n.id && document.querySelectorAll('#' + esc(n.id)).length === 1) { parts.unshift('#' + esc(n.id)); break; }
    let part = n.tagName.toLowerCase();
    const same = n.parentElement ? [...n.parentElement.children].filter((c) => c.tagName === n.tagName) : [];
    if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
    parts.unshift(part);
  }
  const cs = getComputedStyle(el);
  const keys = ['display', 'position', 'top', 'left', 'width', 'height', 'margin', 'padding', 'box-sizing', 'color', 'background-color', 'font-family', 'font-size', 'font-weight', 'line-height', 'border', 'border-radius', 'opacity', 'visibility', 'z-index', 'overflow', 'flex-direction', 'justify-content', 'align-items', 'gap', 'grid-template-columns', 'transform'];
  const styles = {};
  for (const k of keys) { const v = cs.getPropertyValue(k); if (v && !['none', 'normal', 'auto', '0px', 'static', 'visible'].includes(v)) styles[k] = v; }
  const components = [];
  let source = null;
  const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$'));
  for (let f = fiberKey ? el[fiberKey] : null; f && components.length < 12; f = f.return) {
    const t = f.type;
    if (!t || typeof t === 'string') continue;
    const name = t.displayName || t.name || (t.render && (t.render.displayName || t.render.name));
    if (!name) continue;
    components.unshift(name);
    if (!source && f._debugSource) source = f._debugSource.fileName + ':' + f._debugSource.lineNumber;
  }
  const html = el.outerHTML;
  const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
  const tagOf = (n) => n.tagName.toLowerCase() + [...n.classList].slice(0, 2).map((c) => '.' + c).join('');
  const kids = el.parentElement ? [...el.parentElement.children] : [el];
  const at = kids.indexOf(el);
  const from = Math.max(0, Math.min(at - 7, kids.length - 15));
  const siblings = kids.slice(from, from + 15).map((n) => (n === el ? '[picked] ' : '') + tagOf(n));
  if (from > 0) siblings.unshift('… ' + from + ' before');
  if (from + 15 < kids.length) siblings.push('… ' + (kids.length - from - 15) + ' after');
  return { label, selector: parts.join(' > '), text: text.length > 500 ? text.slice(0, 500) + '…' : text, html: html.length > 4000 ? html.slice(0, 4000) + '…' : html, siblings, styles, components, source };
}`;

/**
 * Sets an input whose value is picked, not typed (`Input.insertText` leaves it unchanged); runs in
 * the page with `this` = the element. The native setter, because frameworks replace the element's own.
 * @returns Whether the element is such an input.
 */
const SET_PICKED = `function (text) {
  const formats = { date: 'YYYY-MM-DD', time: 'HH:MM', month: 'YYYY-MM', week: 'YYYY-Www', 'datetime-local': 'YYYY-MM-DDTHH:MM', range: 'a number within its min, max and step', color: '#rrggbb' };
  if (this.tagName !== 'INPUT' || !Object.hasOwn(formats, this.type)) return false;
  if (this.readOnly) throw new Error('the field is read-only');
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  const before = this.value;
  set.call(this, text);
  const now = this.value;
  const took = this.type === 'range' ? text.trim() !== '' && Number(now) === Number(text) : this.type === 'color' ? now.toLowerCase() === text.toLowerCase() : (now === '') === (text === '');
  if (!took) {
    set.call(this, before);
    throw new Error('the ' + this.type + ' field does not take ' + JSON.stringify(text) + '; give ' + formats[this.type]);
  }
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}`;

/**
 * Page text inside the driver's own messages and errors: the model gets it wrapped as untrusted
 * (the extension wraps only a reply's `page`).
 */
const fromPage = (text: string): string => `\n${wrapUntrusted(text)}\n`;

const clip = (s: string, max: number): string => (s.length > max ? `${s.slice(0, max)}… [${s.length - max} more characters]` : s);

const quoted = (type: string | undefined, text: string): string => (type === 'string' ? JSON.stringify(text) : text);

/** `{a: 1, b: Array(2)}`, `[1, "x"]`, `Map(1) {"k" => 1}`; other kinds (errors, dates, nodes) are their description. */
function describePreview(p: ObjectPreview): string {
  const text = quoted(p.type, p.description ?? p.type ?? '');
  const list = (items: string[]) => [...items, ...(p.overflow ? ['…'] : [])].join(', ');
  if (p.entries) return `${text} {${list(p.entries.map((e) => (e.key ? `${describePreview(e.key)} => ` : '') + describePreview(e.value)))}}`;
  if (p.type !== 'object' || (p.subtype && p.subtype !== 'array' && p.subtype !== 'typedarray')) return text;
  const properties = p.properties ?? [];
  const value = (v: (typeof properties)[number]) => (v.valuePreview ? describePreview(v.valuePreview) : quoted(v.type, v.value ?? v.type ?? ''));
  if (p.subtype) return `[${list(properties.map(value))}]`;
  return `${p.description && p.description !== 'Object' ? `${p.description} ` : ''}{${list(properties.map((v) => `${v.name}: ${value(v)}`))}}`;
}

function describe(o: RemoteObject | undefined): string {
  if (!o) return '';
  if (o.type === 'string') return String(o.value);
  if (o.unserializableValue) return o.unserializableValue;
  if (o.value !== undefined) return JSON.stringify(o.value);
  return o.preview ? describePreview(o.preview) : o.description ?? o.type ?? '';
}

function headers(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (isRecord(value)) for (const [k, v] of Object.entries(value)) out[k] = clip(String(v), 500);
  return out;
}

/** Replies and errors carry this outside the untrusted wrapper: a `data:` address is any text the page likes, an http one is percent-encoded. */
const notDownloaded = (url: string, status: number | null = null): string => `${/^https?:/i.test(url) ? clip(url, 500) : 'A file the page made'}${status === null ? '' : ` (HTTP ${status})`} is a download, and the built-in browser refuses downloads.`;

/** A request can have both: canceled after its status came, as when the page never reads the body. */
function outcome(r: RequestEntry): string {
  const parts = [...(r.status !== null ? [String(r.status)] : []), ...(r.failure ? [`FAILED ${r.failure}`] : [])];
  return parts.join(', ') || (r.finished ? 'done' : 'pending');
}

export class PageDriver {
  readonly #cdp: Cdp;
  /** Input coordinates are CSS pixels times this (the emulation scale). */
  #inputScale = 1;
  #touch = false;
  #mainFrameId = '';
  #console: ConsoleEntry[] = [];
  /** Console entries already returned by `console()`. */
  #consoleRead = 0;
  #requests = new Map<string, RequestEntry>();
  #requestSeq = 0;
  #dialog: PageDialog | null = null;
  /** Answers the open dialog (the page waits for it). */
  #answer: ((answer: { accept: boolean; text: string }) => void) | null = null;
  #dialogWaiters = new Set<() => void>();
  #loadWaiters = new Set<() => void>();
  /** The page's own frame is loading a document. */
  #loading = false;
  #commitWaiters = new Set<() => void>();
  #mocks: MockRule[] = [];
  /** `#mocks` patterns, compiled once. */
  #mockPatterns: RegExp[] = [];
  #picking = false;
  /** A download refused since the last action began, for `#settle` to report. */
  #download = '';
  /** The last document request before that action. */
  #before: RequestEntry | undefined;
  #downloadWaiters = new Set<() => void>();
  /** Called when something the panel shows changed (dialog, mocks, picking). */
  onChange: () => void = () => {};
  /** Called with the backend node id of an element the user picked. */
  onPick: (backendNodeId: number) => void = () => {};
  /** Called with the file name of a download, which the owner refuses. */
  onDownload: (file: string) => void = () => {};

  readonly #images: Images;

  constructor(cdp: Cdp, images: Images) {
    this.#cdp = cdp;
    this.#images = images;
  }

  /**
   * The only place pictures are taken. The viewport as shown, at device resolution and without a
   * clip, so the shown tab does not redraw; or, for `page`, the whole page laid out beyond the
   * viewport, which redraws the shown tab while it is taken (a full-page picture cannot be had otherwise).
   * @param page The page's size in CSS pixels and the device pixel ratio, for a full-page picture.
   */
  async #capture(page?: { width: number; height: number; dpr: number }): Promise<Buffer> {
    const shot = await this.#cdp.send<{ data: string }>('Page.captureScreenshot', page
      // Device pixels would make phone pictures three times as large: CSS pixels are enough.
      ? { format: 'jpeg', quality: 80, captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.max(1, page.width), height: Math.max(1, page.height), scale: 1 / page.dpr } }
      : { format: 'png' });
    return Buffer.from(shot.data, 'base64');
  }

  /**
   * Runs `take`, which measures and captures one document. A navigation that commits meanwhile
   * leaves its capture unanswered (see the file comment), so `take` is given up and run again on
   * the page that loaded; nothing here waits for an answer without a limit.
   */
  async #steady<T>(take: () => Promise<T>, attempts = PICTURE_ATTEMPTS): Promise<T> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt && this.#loading) await this.#nextLoad(LOAD_TIMEOUT_MS).promise;
      const commit = this.#next(this.#commitWaiters, PICTURE_TIMEOUT_MS);
      let done: { value: T } | { error: unknown } | boolean;
      try {
        done = await Promise.race([take().then((value) => ({ value }), (error: unknown) => ({ error })), commit.promise]);
      } finally {
        commit.cancel();
      }
      if (done === false) throw new Error(`the page gave no picture in ${PICTURE_TIMEOUT_MS / 1000} s (it may be busy or loading); try again, or read it with the snapshot action`);
      if (done !== true) {
        if ('value' in done) return done.value;
        // What a capture sent while the navigation commits fails with; any other failure is the caller's.
        if (!/Not attached to an active page/.test(errorMessage(done.error))) throw done.error;
      }
    }
    throw new Error('the page navigated while its picture was being taken; wait until it settles (the wait action), then take it again');
  }

  #metrics(): Promise<LayoutMetrics> {
    return this.#cdp.send<LayoutMetrics>('Page.getLayoutMetrics');
  }

  #dpr(): Promise<number> {
    return this.#cdp.send<{ result: RemoteObject }>('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true }).then((r) => Number(r.result.value) || 1, () => 1);
  }

  /** An element's bounding box in viewport CSS pixels, or null when it has none. */
  #box(backendNodeId: number): Promise<Rect | null> {
    return this.#cdp.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId }).then((r) => quadsBox(r.quads), () => null);
  }

  get dialog(): PageDialog | null {
    return this.#dialog;
  }

  get mocks(): MockRule[] {
    return this.#mocks;
  }

  /** Enables the CDP domains; the page must have loaded something (`about:blank`) first. */
  async setup(dialogScript: string): Promise<void> {
    const [tree] = await Promise.all([
      this.#cdp.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree'),
      ...['Page.enable', 'Runtime.enable', 'DOM.enable', 'Log.enable'].map((m) => this.#cdp.send(m)),
      // Bodies are kept for `network`, which shows MAX_BODY_CHARS of one: bounded per tab.
      this.#cdp.send('Network.enable', { maxTotalBufferSize: 20_000_000, maxResourceBufferSize: 5_000_000 }),
      this.#cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: dialogScript }),
      // Without it a page in a minimized or hidden window drops input events.
      this.#cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }),
    ]);
    this.#mainFrameId = tree.frameTree.frame.id;
  }

  onEvent(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case 'Page.loadEventFired':
        this.#wakeLoad();
        break;
      case 'Page.frameStartedLoading':
        if (params['frameId'] === this.#mainFrameId) this.#loading = true;
        break;
      case 'Page.frameStoppedLoading':
        if (params['frameId'] === this.#mainFrameId) {
          this.#loading = false;
          this.#wakeLoad();
        }
        break;
      case 'Page.navigatedWithinDocument':
        // Iframes report these too; only the page's own frame ends a wait.
        if (params['frameId'] === this.#mainFrameId) this.#wakeLoad();
        break;
      case 'Page.frameNavigated': {
        const frame = params['frame'] as { id?: string; parentId?: string; url?: string } | undefined;
        if (frame && !frame.parentId && frame.id) {
          this.#mainFrameId = frame.id;
          this.#wake(this.#commitWaiters);
          // A question of the page that is gone must not stand over the new one.
          if (this.#dialog) {
            this.dismissDialog();
            this.onChange();
          }
          this.#log('info', `--- navigated to ${frame.url ?? ''}`);
        }
        break;
      }
      case 'Page.downloadWillBegin':
        this.#download = String(params['url'] ?? '');
        this.#wake(this.#downloadWaiters);
        this.note(notDownloaded(this.#download));
        this.onDownload(String(params['suggestedFilename'] ?? ''));
        break;
      case 'Runtime.consoleAPICalled': {
        const type = String(params['type'] ?? 'log');
        const level: ConsoleEntry['level'] = type === 'error' || type === 'assert' ? 'error' : type === 'warning' ? 'warning' : type === 'info' ? 'info' : type === 'debug' ? 'debug' : 'log';
        const args = Array.isArray(params['args']) ? (params['args'] as RemoteObject[]) : [];
        const line = args.map(describe).join(' ');
        // Electron's own warning in unpackaged runs, about the page's CSP: not the page's message.
        if (!line.startsWith('%cElectron Security Warning') && !line.startsWith('Electron Security Warning')) this.#log(level, line);
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = params['exceptionDetails'] as ExceptionDetails | undefined;
        const where = d?.url ? ` (${d.url}:${(d.lineNumber ?? 0) + 1})` : '';
        this.#log('error', `Uncaught ${d?.exception?.description ?? d?.text ?? 'error'}${where}`);
        break;
      }
      case 'Log.entryAdded': {
        const e = params['entry'] as { level?: string; text?: string; url?: string } | undefined;
        if (!e) break;
        const level: ConsoleEntry['level'] = e.level === 'error' ? 'error' : e.level === 'warning' ? 'warning' : 'info';
        this.#log(level, `${e.text ?? ''}${e.url ? ` (${e.url})` : ''}`);
        break;
      }
      case 'Network.requestWillBeSent': {
        const requestId = String(params['requestId']);
        const req = params['request'] as { url?: string; method?: string; headers?: unknown } | undefined;
        const type = String(params['type'] ?? 'Other');
        // The page's dialogs travel as requests of their own (src/shared/browser.ts): not the page's traffic.
        if (req?.url?.startsWith(`${DIALOG_SCHEME}:`)) break;
        // A new document of the main frame starts a new page: its requests start over.
        if (type === 'Document' && params['frameId'] === this.#mainFrameId && params['loaderId'] === requestId) this.#requests.clear();
        this.#requests.set(requestId, { id: String(++this.#requestSeq), requestId, frameId: String(params['frameId'] ?? ''), method: req?.method ?? 'GET', url: req?.url ?? '', type, status: null, failure: null, mimeType: '', requestHeaders: headers(req?.headers), responseHeaders: {}, finished: false });
        while (this.#requests.size > MAX_REQUESTS) this.#requests.delete(this.#requests.keys().next().value!);
        break;
      }
      case 'Network.responseReceived': {
        const r = this.#requests.get(String(params['requestId']));
        const res = params['response'] as { status?: number; mimeType?: string; headers?: unknown } | undefined;
        if (r && res) Object.assign(r, { status: res.status ?? null, mimeType: res.mimeType ?? '', responseHeaders: headers(res.headers) });
        break;
      }
      case 'Network.loadingFinished': {
        const r = this.#requests.get(String(params['requestId']));
        if (r) r.finished = true;
        break;
      }
      case 'Network.loadingFailed': {
        const r = this.#requests.get(String(params['requestId']));
        if (r) Object.assign(r, { failure: params['canceled'] ? 'canceled' : String(params['errorText'] ?? 'failed'), finished: true });
        break;
      }
      case 'Fetch.requestPaused':
        void this.#onPaused(params).catch(() => {
          // The request went away (navigation, closed tab).
        });
        break;
      case 'Overlay.inspectNodeRequested':
        if (typeof params['backendNodeId'] === 'number') this.onPick(params['backendNodeId']);
        // Picking stays on until the user turns it off.
        if (this.#picking) void this.#inspect(true).catch(() => {});
        break;
      default:
        break;
    }
  }

  /** Adds nullcode's own line to the tab's console (what the agent reads with `console`). */
  note(text: string): void {
    this.#log('warning', `[nullcode] ${text}`);
  }

  #log(level: ConsoleEntry['level'], text: string): void {
    this.#console.push({ level, text: clip(text, MAX_ENTRY_CHARS) });
    if (this.#console.length > MAX_CONSOLE) {
      const drop = this.#console.length - MAX_CONSOLE;
      this.#console.splice(0, drop);
      this.#consoleRead = Math.max(0, this.#consoleRead - drop);
    }
  }

  #wake(waiters: Set<() => void>): void {
    for (const wake of waiters) wake();
    waiters.clear();
  }

  #wakeLoad(): void {
    this.#wake(this.#loadWaiters);
  }

  /** Resolves when `waiters` are woken, or after `ms`; true when woken. */
  #next(waiters: Set<() => void>, ms: number): { promise: Promise<boolean>; cancel: () => void } {
    let wake: () => void = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = new Promise<boolean>((resolve) => {
      wake = () => { clearTimeout(timer); resolve(true); };
      timer = setTimeout(() => { waiters.delete(wake); resolve(false); }, ms);
      waiters.add(wake);
    });
    return { promise, cancel: () => { clearTimeout(timer); waiters.delete(wake); } };
  }

  /** The next load (or same-document navigation). */
  #nextLoad(ms: number): { promise: Promise<boolean>; cancel: () => void } {
    return this.#next(this.#loadWaiters, ms);
  }

  /**
   * @param target A URL (checked by the caller), or `back`, `forward`, `reload`.
   * @returns A note when the page did not finish loading in time.
   */
  async navigate(target: string): Promise<string> {
    this.#noDialog();
    const load = this.#nextLoad(LOAD_TIMEOUT_MS);
    try {
      if (target === 'reload') await this.#cdp.send('Page.reload');
      else if (target === 'back' || target === 'forward') {
        const h = await this.#cdp.send<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory');
        const entry = h.entries[h.currentIndex + (target === 'back' ? -1 : 1)];
        if (!entry) throw new Error(`there is no page to go ${target} to`);
        await this.#cdp.send('Page.navigateToHistoryEntry', { entryId: entry.id });
      } else {
        const r = await this.#cdp.send<{ errorText?: string; isDownload?: boolean }>('Page.navigate', { url: target });
        // The download itself is announced only after this answer: waited for, so the next action does not take it for its own.
        if (r.isDownload) {
          await this.#next(this.#downloadWaiters, SETTLE_MS).promise;
          // The address after redirects.
          throw new Error(`${notDownloaded(this.#document()?.url ?? target, this.documentStatus())} The tab still shows the page it had.`);
        }
        if (r.errorText && r.errorText !== 'net::ERR_ABORTED') throw new Error(`${target}: ${r.errorText}`);
      }
    } catch (error) {
      load.cancel();
      throw error;
    }
    return (await load.promise) ? '' : `The page is still loading after ${LOAD_TIMEOUT_MS / 1000} s.`;
  }

  documentStatus(): number | null {
    return this.#document()?.status ?? null;
  }

  /** The last request for a document of the page's own frame. */
  #document(): RequestEntry | undefined {
    return [...this.#requests.values()].findLast((r) => r.type === 'Document' && r.frameId === this.#mainFrameId);
  }

  async snapshot(): Promise<string> {
    // A page that waits for a dialog cannot answer.
    this.#noDialog();
    const { nodes } = await this.#cdp.send<{ nodes: AxNode[] }>('Accessibility.getFullAXTree');
    return formatSnapshot(nodes);
  }

  /** `console`: entries since the last call, or all kept. */
  console(all: boolean, level: 'all' | 'error' | 'warning'): string {
    const from = all ? 0 : this.#consoleRead;
    this.#consoleRead = this.#console.length;
    const entries = this.#console.slice(from).filter((e) => level === 'all' || e.level === 'error' || (level === 'warning' && e.level === 'warning'));
    return entries.map((e) => `[${e.level}] ${e.text}`).join('\n');
  }

  /** `network` without an id. */
  network(filter: string, failed: boolean, all: boolean): string {
    const lines: string[] = [];
    for (const r of this.#requests.values()) {
      if (!all && STATIC_TYPES.has(r.type)) continue;
      if (filter && !r.url.includes(filter)) continue;
      const bad = r.failure !== null || (r.status !== null && r.status >= 400);
      if (failed && !bad) continue;
      const result = outcome(r);
      lines.push(`#${r.id} ${r.method} ${clip(r.url, 500)} → ${result} (${r.type}${r.mimeType ? `, ${r.mimeType}` : ''})`);
    }
    return lines.join('\n');
  }

  /** `network` with an id: headers and body. */
  async request(id: string): Promise<string> {
    const r = [...this.#requests.values()].find((x) => x.id === id.replace(/^#/, ''));
    if (!r) throw new Error(`no request #${id}; list them with the network action`);
    const lines = [`${r.method} ${r.url}`, `status: ${outcome(r)}`, 'request headers:', ...Object.entries(r.requestHeaders).map(([k, v]) => `  ${k}: ${v}`), 'response headers:', ...Object.entries(r.responseHeaders).map(([k, v]) => `  ${k}: ${v}`)];
    if (r.finished && !r.failure) {
      try {
        const body = await this.#cdp.send<{ body: string; base64Encoded: boolean }>('Network.getResponseBody', { requestId: r.requestId });
        lines.push('body:', body.base64Encoded ? `(binary, ${Math.floor((body.body.length * 3) / 4)} bytes)` : clip(body.body, MAX_BODY_CHARS));
      } catch (error) {
        lines.push(`body: unavailable (${errorMessage(error)})`);
      }
    }
    return lines.join('\n');
  }

  async evaluate(expression: string): Promise<string> {
    this.#noDialog();
    const r = await this.#raceDialog(this.#run(expression));
    if (r === 'dialog') return this.#settle(r);
    if (r.exceptionDetails) throw new Error(`the expression threw:${fromPage(clip(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text ?? 'error', MAX_EVAL_CHARS))}`);
    const v = r.result;
    const text = v.type === 'undefined' ? 'undefined' : v.unserializableValue ?? (v.value !== undefined ? JSON.stringify(v.value, null, 2) : (v.description ?? v.type ?? ''));
    return clip(text, MAX_EVAL_CHARS);
  }

  /**
   * `replMode` lets a later call declare the same `const` again and allows top-level `await`, but
   * leaves a promise that is the result itself unawaited, so the value is read in a second step.
   */
  async #run(expression: string): Promise<Evaluated> {
    const r = await this.#cdp.send<Evaluated>('Runtime.evaluate', { expression, replMode: true, awaitPromise: true, userGesture: true, timeout: LOAD_TIMEOUT_MS });
    const { objectId } = r.result;
    try {
      if (r.exceptionDetails || !objectId) return r;
      return await this.#cdp.send<Evaluated>('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function () { return this; }', awaitPromise: true, returnByValue: true });
    } finally {
      for (const id of [objectId, r.exceptionDetails?.exception?.objectId]) if (id) this.#cdp.send('Runtime.releaseObject', { objectId: id }).catch(() => {});
    }
  }

  #noDialog(): void {
    if (this.#dialog) throw new Error(`the page shows a ${this.#dialog.type} dialog; answer it with the dialog action first. Its message:${fromPage(this.#dialog.message)}`);
  }

  /** Runs an input command, returning early when it opens a dialog (it completes only after the dialog closes). */
  async #raceDialog<T>(work: Promise<T>): Promise<T | 'dialog'> {
    let wake: () => void = () => {};
    const opened = new Promise<'dialog'>((resolve) => { wake = () => resolve('dialog'); });
    this.#dialogWaiters.add(wake);
    try {
      return await Promise.race([work, opened]);
    } finally {
      this.#dialogWaiters.delete(wake);
      // Rejections of an input command left behind (closed page) are of no interest.
      work.catch(() => {});
    }
  }

  /** Before an action that ends in `#settle`. */
  #begin(): void {
    this.#download = '';
    this.#before = this.#document();
  }

  /** After an action: waits for a navigation it started, and reports a dialog it opened or a download it began. */
  async #settle(result: unknown): Promise<string> {
    if (result === 'dialog' || this.#dialog) return `The page opened a ${this.#dialog?.type ?? 'JavaScript'} dialog; answer it with the dialog action. Its message:${fromPage(this.#dialog?.message ?? '')}`;
    const load = this.#nextLoad(SETTLE_MS);
    if (await load.promise) {
      // Something loaded or navigated: give a full load its time.
      const more = this.#nextLoad(LOAD_TIMEOUT_MS);
      const busy = await this.#cdp.send<{ result: RemoteObject }>('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }).then((r) => r.result.value !== 'complete', () => false);
      if (busy) await more.promise;
      more.cancel();
      // An answer that opened no page: a download is announced a moment later.
      const last = this.#document();
      if (last?.failure && last !== this.#before && !this.#download) await this.#next(this.#downloadWaiters, SETTLE_MS).promise;
    }
    return this.#download && notDownloaded(this.#download);
  }

  async #object(ref: string, scroll = false): Promise<{ backendNodeId: number; objectId: string }> {
    const backendNodeId = parseRef(ref);
    let objectId: string | undefined;
    try {
      objectId = (await this.#cdp.send<{ object: RemoteObject }>('DOM.resolveNode', { backendNodeId })).object.objectId;
    } catch {
      objectId = undefined;
    }
    if (!objectId) throw new Error(`element ${ref} is gone; take a new snapshot`);
    if (scroll) await this.#cdp.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => {});
    return { backendNodeId, objectId };
  }

  /** `this` in `fn` is the element. */
  async #call<T>(objectId: string, fn: string, args: unknown[] = []): Promise<T> {
    const r = await this.#cdp.send<Evaluated>('Runtime.callFunctionOn', { objectId, functionDeclaration: fn, arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`the page reported:${fromPage(clip(r.exceptionDetails.exception?.description?.split('\n')[0] ?? r.exceptionDetails.text ?? 'error', MAX_ENTRY_CHARS))}`);
    return r.result.value as T;
  }

  /** The center of an element in view, and what covers that point if it is not the element. */
  async #point(ref: string): Promise<{ x: number; y: number; covered: string }> {
    const { backendNodeId, objectId } = await this.#object(ref, true);
    let quads: number[][];
    try {
      ({ quads } = await this.#cdp.send<{ quads: number[][] }>('DOM.getContentQuads', { backendNodeId }));
    } catch {
      quads = [];
    }
    const quad = quads.find((q) => Math.abs((q[4]! - q[0]!) * (q[5]! - q[1]!)) > 1);
    if (!quad) throw new Error(`element ${ref} is not visible (no size or display: none)`);
    const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
    const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
    let covered = '';
    try {
      const hit = await this.#cdp.send<{ backendNodeId: number }>('DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: true });
      if (hit.backendNodeId !== backendNodeId) {
        const other = await this.#cdp.send<{ object: RemoteObject }>('DOM.resolveNode', { backendNodeId: hit.backendNodeId });
        if (other.object.objectId) {
          const inside = await this.#cdp.send<{ result: RemoteObject }>('Runtime.callFunctionOn', { objectId, functionDeclaration: 'function (o) { return this.contains(o) || o.contains(this); }', arguments: [{ objectId: other.object.objectId }], returnByValue: true });
          if (inside.result.value !== true) covered = other.object.description ?? 'another element';
        }
      }
    } catch {
      // Hit testing is a hint only.
    }
    return { x, y, covered };
  }

  /** `click` and `hover`. */
  async click(ref: string, options: { double?: boolean; button?: 'left' | 'right' | 'middle'; hoverOnly?: boolean }): Promise<string> {
    this.#begin();
    const { note, result } = await this.#click(ref, options);
    return [note, await this.#settle(result)].filter(Boolean).join('\n');
  }

  /** A click or hover without `#settle`: its covered-element note, and `'dialog'` if it opened one. */
  async #click(ref: string, options: { double?: boolean; button?: 'left' | 'right' | 'middle'; hoverOnly?: boolean }): Promise<{ note: string; result: unknown }> {
    this.#noDialog();
    const { x, y, covered } = await this.#point(ref);
    const at = { x: x * this.#inputScale, y: y * this.#inputScale };
    let result: unknown;
    if (options.hoverOnly) {
      result = await this.#raceDialog(this.#cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at }));
    } else if (this.#touch && (options.button ?? 'left') === 'left') {
      const taps = options.double ? 2 : 1;
      result = await this.#raceDialog((async () => {
        for (let i = 0; i < taps; i++) {
          await this.#cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
          await this.#cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        }
      })());
    } else {
      const button = options.button ?? 'left';
      result = await this.#raceDialog((async () => {
        await this.#cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
        for (let i = 1; i <= (options.double ? 2 : 1); i++) {
          await this.#cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button, clickCount: i });
          await this.#cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button, clickCount: i });
        }
      })());
    }
    const note = covered ? `Note: another element covers the center of ${ref}, so it got the ${options.hoverOnly ? 'hover' : 'click'}. The page describes it as:${fromPage(clip(covered, 500))}` : '';
    return { note, result };
  }

  async type(ref: string, text: string, clear: boolean, submit: boolean): Promise<string> {
    this.#begin();
    return this.#settle(await this.#type(ref, text, clear, submit));
  }

  /** Typing without `#settle`: `'dialog'` if it opened one. */
  async #type(ref: string, text: string, clear: boolean, submit: boolean): Promise<unknown> {
    this.#noDialog();
    const { backendNodeId, objectId } = await this.#object(ref, true);
    await this.#cdp.send('DOM.focus', { backendNodeId }).catch(() => {
      throw new Error(`element ${ref} cannot take focus`);
    });
    let result: unknown = await this.#raceDialog(this.#call<boolean>(objectId, SET_PICKED, [text]));
    if (result === false && clear) {
      await this.#call(objectId, `function () {
        if (typeof this.select === 'function' && 'value' in this) this.select();
        else { const r = document.createRange(); r.selectNodeContents(this); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
      }`);
      if (!text) await this.#key('Delete');
    }
    if (result === false && text) result = await this.#raceDialog(this.#cdp.send('Input.insertText', { text }));
    if (result !== 'dialog' && submit) result = await this.#raceDialog(this.#key('Enter'));
    return result;
  }

  /**
   * `fill_form`. One `#settle` after the last field, not one per field (each idles
   * `SETTLE_MS` without a load). A dialog stops the loop at once; a field that navigated away makes
   * the next one fail with "element is gone".
   */
  async fill(fields: Array<{ ref: string; value: string }>): Promise<string> {
    this.#begin();
    const notes: string[] = [];
    let result: unknown = null;
    for (const f of fields) {
      this.#noDialog();
      const { objectId } = await this.#object(f.ref);
      const kind = await this.#call<string>(objectId, "function () { return this.tagName === 'SELECT' ? 'select' : this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio') ? this.type : 'text'; }");
      if (kind === 'select') await this.select(f.ref, [f.value]);
      else if (kind === 'checkbox' || kind === 'radio') {
        if (f.value !== 'true' && f.value !== 'false') throw new Error(`${f.ref} is a ${kind}: its value must be "true" or "false"`);
        const want = f.value === 'true';
        // Clicking a checked radio leaves it checked: another option of the group unchecks it.
        if (kind === 'radio' && !want) throw new Error(`${f.ref} is a radio button: it cannot be unchecked, set another option of its group to "true"`);
        const now = await this.#call<boolean>(objectId, 'function () { return this.checked; }');
        if (now !== want) {
          const r = await this.#click(f.ref, {});
          if (r.note) notes.push(r.note);
          result = r.result;
        }
      } else result = await this.#type(f.ref, f.value, true, false);
      if (result === 'dialog') break;
    }
    notes.push(await this.#settle(result));
    return notes.filter(Boolean).join('\n');
  }

  async select(ref: string, values: string[]): Promise<string> {
    this.#noDialog();
    const { objectId } = await this.#object(ref);
    const picked = await this.#call<string[]>(objectId, `function (values) {
      if (this.tagName !== 'SELECT') throw new Error('not a <select>');
      const match = (o) => values.includes(o.value) || values.includes(o.label.trim()) || values.includes(o.textContent.trim());
      const options = [...this.options];
      const chosen = this.multiple ? options.filter(match) : options.filter(match).slice(0, 1);
      if (!chosen.length) throw new Error('no option matches ' + JSON.stringify(values) + '; options: ' + JSON.stringify(options.slice(0, 50).map((o) => o.label.trim())));
      for (const o of options) o.selected = chosen.includes(o);
      this.dispatchEvent(new Event('input', { bubbles: true }));
      this.dispatchEvent(new Event('change', { bubbles: true }));
      return chosen.map((o) => o.label.trim());
    }`, [values]);
    return `Selected ${picked.map((p) => JSON.stringify(p)).join(', ')}.`;
  }

  async #key(combo: string): Promise<void> {
    const k = parseKey(combo);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
    // macOS turns shortcuts into editing commands before the page's process, which CDP keys do not pass.
    const commands = k.code === 'KeyA' && (k.modifiers === 2 || k.modifiers === 4) ? { commands: ['selectAll'] } : {};
    await this.#cdp.send('Input.dispatchKeyEvent', k.text ? { type: 'keyDown', ...base, text: k.text, unmodifiedText: k.text } : { type: 'rawKeyDown', ...base, ...commands });
    await this.#cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  async press(combo: string): Promise<string> {
    this.#noDialog();
    this.#begin();
    return this.#settle(await this.#raceDialog(this.#key(combo)));
  }

  /**
   * A dialog the page opened; the page waits until it is answered.
   * @returns The answer for the page. A dialog that comes while one is open is dismissed.
   */
  openDialog(d: PageDialog): Promise<{ accept: boolean; text: string }> {
    if (this.#dialog) return Promise.resolve({ accept: false, text: '' });
    this.#dialog = d;
    const answered = new Promise<{ accept: boolean; text: string }>((resolve) => { this.#answer = resolve; });
    for (const wake of this.#dialogWaiters) wake();
    this.onChange();
    return answered;
  }

  /** `dialog`, and the panel's answer. */
  async answerDialog(accept: boolean, text?: string): Promise<string> {
    const d = this.#dialog;
    if (!d || !this.#answer) throw new Error('no dialog is open');
    this.#answer({ accept, text: text ?? d.defaultPrompt });
    this.#dialog = null;
    this.#answer = null;
    this.onChange();
    return `${accept ? 'Accepted' : 'Dismissed'} the ${d.type}.`;
  }

  /** Lets a waiting page go on (the tab closes). */
  dismissDialog(): void {
    this.#answer?.({ accept: false, text: '' });
    this.#dialog = null;
    this.#answer = null;
  }

  /** `wait` with a timeout alone. */
  async pause(ms: number): Promise<string> {
    this.#noDialog();
    const stop = new AbortController();
    try {
      const r = await this.#raceDialog(delay(ms, undefined, { signal: stop.signal }));
      return r === 'dialog' ? await this.#settle(r) : `Waited ${ms / 1000} s.`;
    } finally {
      stop.abort();
    }
  }

  async wait(options: { text?: string; gone?: string; timeoutMs: number }): Promise<string> {
    const until = Date.now() + options.timeoutMs;
    const goneRef = options.gone && isRef(options.gone) ? options.gone : null;
    for (;;) {
      this.#noDialog();
      // Searched in the page: the body's text stays there.
      const expression = `(() => { const b = document.body ? document.body.innerText : ''; return [${JSON.stringify(options.text ?? '')}, ${JSON.stringify(goneRef ? '' : options.gone ?? '')}].map((t) => !!t && b.includes(t)); })()`;
      const read = await this.#raceDialog(this.#cdp.send<{ result: RemoteObject }>('Runtime.evaluate', { expression, returnByValue: true }));
      // The next round reports the dialog, or reads again if it is already answered.
      if (read === 'dialog') continue;
      const [hasText, hasGone] = Array.isArray(read.result.value) ? (read.result.value as boolean[]) : [false, false];
      let ok = !options.text || hasText;
      if (ok && goneRef) {
        const alive = await this.#object(goneRef).then((o) => this.#call<boolean>(o.objectId, 'function () { return this.isConnected && !!(this.offsetWidth || this.offsetHeight || this.getClientRects().length); }'), () => false);
        if (alive) ok = false;
      } else if (ok && hasGone) ok = false;
      if (ok) return 'Done.';
      if (Date.now() >= until) throw new Error(`still waiting after ${options.timeoutMs / 1000} s`);
      await delay(200);
    }
  }

  async screenshot(options: { ref?: string; fullPage?: boolean }): Promise<{ data: Buffer; mimeType: string; note: string }> {
    this.#noDialog();
    // A ref is of the document it was read in: on the page that loaded it may name another element.
    return this.#steady(() => this.#shoot(options), options.ref ? 1 : PICTURE_ATTEMPTS);
  }

  async #shoot(options: { ref?: string; fullPage?: boolean }): Promise<{ data: Buffer; mimeType: string; note: string }> {
    if (options.fullPage && !options.ref) {
      const [metrics, dpr] = await Promise.all([this.#metrics(), this.#dpr()]);
      const size = metrics.cssContentSize;
      const height = Math.min(size.height, MAX_SHOT_HEIGHT);
      const note = size.height > MAX_SHOT_HEIGHT ? `The page is ${Math.round(size.height)} px tall; the picture shows the top ${MAX_SHOT_HEIGHT} px.` : '';
      return { data: await this.#capture({ width: size.width, height, dpr }), mimeType: 'image/jpeg', note };
    }
    // Scrolled first: the metrics then describe the view the element is in.
    const target = options.ref ? await this.#object(options.ref, true) : null;
    // Taken with the metrics, so it shows the page as they describe it.
    const [metrics, box, png] = await Promise.all([this.#metrics(), target ? this.#box(target.backendNodeId) : null, this.#capture()]);
    const vv = metrics.cssVisualViewport;
    const crop: { region?: Rect; factor: number } = { factor: 1 };
    let note = '';
    if (target) {
      const plan = box ? planPicture(box, { width: vv.clientWidth, height: vv.clientHeight }) : null;
      if (!plan) throw new Error(`element ${options.ref} is not visible`);
      crop.region = plan.visible;
      if (plan.clipped) note = 'The element is larger than the viewport; the picture shows its visible part.';
    }
    return { data: this.#images.picture(png, vv.clientWidth, crop), mimeType: 'image/png', note };
  }

  /**
   * @param fill The view size for `responsive` (the panel, or a default while not shown).
   * @param scale How much the view shrinks an emulated viewport (`fitDevice`).
   */
  async emulate(e: Emulation, fill: { width: number; height: number }, scale: number): Promise<void> {
    const vp = emulatedViewport(e);
    const s = vp ? scale : 1;
    this.#inputScale = s;
    this.#touch = !!vp?.mobile;
    const net = NETWORK_CONDITIONS[e.network];
    await Promise.all([
      this.#cdp.send('Emulation.setDeviceMetricsOverride', vp
        ? { width: vp.width, height: vp.height, deviceScaleFactor: vp.dpr, mobile: vp.mobile, scale: s, screenWidth: vp.width, screenHeight: vp.height }
        : { width: Math.max(1, Math.round(fill.width)), height: Math.max(1, Math.round(fill.height)), deviceScaleFactor: 0, mobile: false }),
      this.#cdp.send('Emulation.setUserAgentOverride', { userAgent: vp?.userAgent ?? '' }),
      this.#cdp.send('Emulation.setTouchEmulationEnabled', vp?.mobile ? { enabled: true, maxTouchPoints: 5 } : { enabled: false }),
      this.#cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: e.colorScheme === 'system' ? '' : e.colorScheme }] }),
      this.#cdp.send('Network.emulateNetworkConditions', { offline: net.offline, latency: net.latency, downloadThroughput: net.download, uploadThroughput: net.upload }),
      this.#cdp.send('Emulation.setCPUThrottlingRate', { rate: e.cpu }),
    ]);
  }

  async setMocks(rules: MockRule[]): Promise<void> {
    this.#mocks = rules;
    this.#mockPatterns = rules.map((r) => urlPattern(r.pattern));
    if (rules.length) await this.#cdp.send('Fetch.enable', { patterns: rules.map((r) => ({ urlPattern: r.pattern, requestStage: 'Request' })) });
    else await this.#cdp.send('Fetch.disable');
    this.onChange();
  }

  async #onPaused(params: Record<string, unknown>): Promise<void> {
    const requestId = String(params['requestId']);
    const url = String((params['request'] as { url?: string } | undefined)?.url ?? '');
    const rule = this.#mocks[this.#mockPatterns.findIndex((p) => p.test(url))];
    if (!rule) return void (await this.#cdp.send('Fetch.continueRequest', { requestId }));
    if (rule.delayMs) await delay(rule.delayMs);
    if (rule.abort) return void (await this.#cdp.send('Fetch.failRequest', { requestId, errorReason: 'Failed' }));
    if (!rule.status) return void (await this.#cdp.send('Fetch.continueRequest', { requestId }));
    const own = Object.entries(rule.headers).map(([name, value]) => ({ name, value }));
    const responseHeaders = own.some((h) => h.name.toLowerCase() === 'content-type') ? own : [{ name: 'content-type', value: rule.contentType }, ...own];
    await this.#cdp.send('Fetch.fulfillRequest', { requestId, responseCode: rule.status, responseHeaders, body: Buffer.from(rule.body).toString('base64') });
  }

  async setPicking(on: boolean): Promise<void> {
    if (on === this.#picking) return;
    this.#picking = on;
    if (on) await this.#cdp.send('Overlay.enable');
    await this.#inspect(on);
    this.onChange();
  }

  async #inspect(on: boolean): Promise<void> {
    await this.#cdp.send('Overlay.setInspectMode', on
      ? { mode: 'searchForNode', highlightConfig: { showInfo: true, showStyles: true, showAccessibilityInfo: true, contentColor: { r: 111, g: 168, b: 220, a: 0.55 }, paddingColor: { r: 147, g: 196, b: 125, a: 0.45 }, marginColor: { r: 246, g: 178, b: 107, a: 0.45 }, borderColor: { r: 255, g: 255, b: 255, a: 0.6 } } }
      : { mode: 'none', highlightConfig: {} });
  }

  /**
   * What the agent gets about a picked element: its data, and a picture of the whole viewport as the
   * user sees it with the element framed (nothing is scrolled or laid out).
   */
  async pickInfo(backendNodeId: number): Promise<PickedInfo> {
    const ref = refOf(backendNodeId);
    const { objectId } = await this.#object(ref);
    const [info, metrics, dpr, box, whole] = await Promise.all([
      this.#call<ElementInfo>(objectId, ELEMENT_INFO),
      this.#metrics(),
      this.#dpr(),
      this.#box(backendNodeId),
      // One attempt: the page that loaded after a navigation is not the one the element was picked in.
      this.#steady(() => this.#capture(), 1).catch(() => null),
    ]);
    const vv = metrics.cssVisualViewport;
    const plan = box ? planPicture(box, { width: vv.clientWidth, height: vv.clientHeight }) : null;
    const r = (n: number) => Math.round(n);
    const facts = [
      `viewport ${r(vv.clientWidth)}×${r(vv.clientHeight)} CSS px, device pixel ratio ${dpr}, scrolled to ${r(vv.pageX)},${r(vv.pageY)}`,
      box ? `element box in the page: ${r(box.x + vv.pageX)},${r(box.y + vv.pageY)}, ${r(box.width)}×${r(box.height)}` : 'element has no box (not rendered)',
      plan && whole ? `the picture is the whole viewport${plan.factor === 1 ? ', 1 image px per CSS px' : `, ${Math.round(plan.factor * 100) / 100} image px per CSS px`}; the element is in the magenta frame at ${plan.frame.x},${plan.frame.y}, ${plan.frame.width}×${plan.frame.height} px` : '',
      plan?.clipped && whole ? `the element reaches past the viewport (top ${plan.beyond.top}, right ${plan.beyond.right}, bottom ${plan.beyond.bottom}, left ${plan.beyond.left} CSS px): the picture shows its visible part` : '',
    ].filter(Boolean).join('\n');
    const image = plan && whole ? this.#images.picture(whole, vv.clientWidth, { factor: plan.factor, frame: plan.frame }) : null;
    return { info, image, facts };
  }
}
