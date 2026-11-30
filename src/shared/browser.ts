/**
 * The built-in browser: protocol between the browser pi extension (pi-extensions/browser.ts), the
 * main process (src/main/browser/) and the renderer, and the pure helpers all three share.
 *
 * - Pages run in the main process, in `WebContentsView`s of a separate in-memory Electron session
 *   (no cookies of the user, nothing on disk, gone after quitting), driven over CDP through
 *   `webContents.debugger`: no debugging port is opened.
 * - Every session has its own tabs. The agent works on its own tab (`agentTabId`); the user may
 *   look at another one meanwhile.
 * - A tool call is a request on the `browser` event channel of src/shared/extension-rpc.ts
 *   (`{id, tool, args}`); the main process answers with the extension command
 *   `/nc-browser-reply <nonce> <id> <encoded reply>`, which pi runs while the turn streams.
 */
import { NONCE } from './extension-rpc.ts';
import { isRecord } from './guards.ts';

/** Environment variable that turns the browser tools on (`1`); set by the app from the Agent setting `browserTools`. */
export const BROWSER_ENV = 'NULLCODE_BROWSER';
/** Event channel of tool requests. */
export const BROWSER_CHANNEL = 'browser';
/**
 * Scheme of the page dialogs: a page's `alert`, `confirm` and `prompt` are replaced
 * (`dialogScript`) by a synchronous request to `nullcode-dialog://tab/<token>`, which the main
 * process holds until the agent or the panel answers. Electron's own dialogs are off for these
 * pages: it would show a system window, and one answered over CDP stays on screen. A page whose
 * Permissions-Policy forbids synchronous requests gets its dialogs dismissed
 * (`nullcode-dialog://tab/<token>/dismissed` reports them).
 */
export const DIALOG_SCHEME = 'nullcode-dialog';
/** Longest dialog message kept. */
export const MAX_DIALOG_MESSAGE = 10_000;

/**
 * The script every frame of a tab runs before its own: page dialogs ask the main process.
 * @param token The tab's dialog token (letters and digits).
 */
export function dialogScript(token: string): string {
  // The natives are taken before the page's scripts run, so a page that patches them later never
  // sees the token. The main process accepts it only from this tab anyway (src/main/browser/service.ts).
  return `(() => {
  const XHR = XMLHttpRequest, open = XHR.prototype.open, send = XHR.prototype.send;
  const text = Object.getOwnPropertyDescriptor(XHR.prototype, 'responseText').get;
  const nativeFetch = fetch, stringify = JSON.stringify, parse = JSON.parse;
  const ask = (type, message, def) => {
    const body = stringify({ type, message: String(message === undefined ? '' : message), defaultPrompt: String(def === undefined ? '' : def) });
    try {
      const x = new XHR();
      open.call(x, 'POST', '${DIALOG_SCHEME}://tab/${token}', false);
      send.call(x, body);
      return parse(text.call(x));
    } catch {
      // A Permissions-Policy without sync-xhr forbids the wait: dismissed, as in a browser with
      // dialogs off, and reported to the agent instead.
      nativeFetch('${DIALOG_SCHEME}://tab/${token}/dismissed', { method: 'POST', body }).catch(() => {});
      return { accept: false, text: '' };
    }
  };
  window.alert = function alert(message) { ask('alert', message, ''); };
  window.confirm = function confirm(message) { return ask('confirm', message, '').accept === true; };
  window.prompt = function prompt(message, def) { const r = ask('prompt', message, def); return r.accept === true ? String(r.text) : null; };
})();`;
}

/** Extension command that carries a reply to a request. */
export const BROWSER_REPLY_COMMAND = 'nc-browser-reply';

export const BROWSER_TOOLS = [
  'browser_tabs',
  'browser_navigate',
  'browser_snapshot',
  'browser_click',
  'browser_hover',
  'browser_type',
  'browser_fill_form',
  'browser_select',
  'browser_press',
  'browser_dialog',
  'browser_wait',
  'browser_screenshot',
  'browser_console',
  'browser_network',
  'browser_evaluate',
  'browser_emulate',
  'browser_mock',
  'browser_cookies',
] as const;
/** A browser tool name. */
export type BrowserTool = (typeof BROWSER_TOOLS)[number];

/** A tool call sent to the main process. */
export interface BrowserRequest {
  /** Matches the reply (`NONCE` of src/shared/extension-rpc.ts). */
  id: string;
  tool: BrowserTool;
  args: Record<string, unknown>;
  /** The model accepts images (screenshots are sent as images only then). */
  images: boolean;
}

/** The main process's answer. `text` is the tool's own words; `page` is text from the page (untrusted). */
export type BrowserReply =
  | { ok: true; text: string; page?: string; image?: { file: string; mimeType: string } }
  | { ok: false; message: string };

/** Validates a request from the extension. */
export function isBrowserRequest(value: unknown): value is BrowserRequest {
  return isRecord(value) && typeof value['id'] === 'string' && NONCE.test(value['id'])
    && typeof value['tool'] === 'string' && (BROWSER_TOOLS as readonly string[]).includes(value['tool'])
    && isRecord(value['args']) && typeof value['images'] === 'boolean';
}

/** Validates a reply from the main process. */
export function isBrowserReply(value: unknown): value is BrowserReply {
  if (!isRecord(value)) return false;
  if (value['ok'] === false) return typeof value['message'] === 'string';
  if (value['ok'] !== true || typeof value['text'] !== 'string') return false;
  if (value['page'] !== undefined && typeof value['page'] !== 'string') return false;
  const image = value['image'];
  return image === undefined || (isRecord(image) && typeof image['file'] === 'string' && typeof image['mimeType'] === 'string');
}

// ---- emulation ----

/** A device of the device menu. Sizes are CSS pixels in portrait. */
export interface DeviceDef {
  id: string;
  name: string;
  group: 'phone' | 'tablet' | 'laptop';
  width: number;
  height: number;
  dpr: number;
  /** Mobile viewport and touch input. */
  mobile: boolean;
  userAgent: string | null;
}

const IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IPAD_UA = 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';
const GALAXY_UA = 'Mozilla/5.0 (Linux; Android 14; SM-S921B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36';

/** The device menu, in order. */
export const DEVICES: readonly DeviceDef[] = [
  { id: 'iphone-se', name: 'iPhone SE', group: 'phone', width: 375, height: 667, dpr: 2, mobile: true, userAgent: IOS_UA },
  { id: 'iphone-15', name: 'iPhone 15', group: 'phone', width: 393, height: 852, dpr: 3, mobile: true, userAgent: IOS_UA },
  { id: 'iphone-15-pro-max', name: 'iPhone 15 Pro Max', group: 'phone', width: 430, height: 932, dpr: 3, mobile: true, userAgent: IOS_UA },
  { id: 'pixel-8', name: 'Pixel 8', group: 'phone', width: 412, height: 915, dpr: 2.625, mobile: true, userAgent: ANDROID_UA },
  { id: 'galaxy-s24', name: 'Galaxy S24', group: 'phone', width: 360, height: 780, dpr: 3, mobile: true, userAgent: GALAXY_UA },
  { id: 'ipad-mini', name: 'iPad mini', group: 'tablet', width: 768, height: 1024, dpr: 2, mobile: true, userAgent: IPAD_UA },
  { id: 'ipad-air', name: 'iPad Air', group: 'tablet', width: 820, height: 1180, dpr: 2, mobile: true, userAgent: IPAD_UA },
  { id: 'ipad-pro', name: 'iPad Pro 12.9"', group: 'tablet', width: 1024, height: 1366, dpr: 2, mobile: true, userAgent: IPAD_UA },
  { id: 'laptop', name: '1280 × 800', group: 'laptop', width: 1280, height: 800, dpr: 1, mobile: false, userAgent: null },
  { id: 'laptop-l', name: '1440 × 900', group: 'laptop', width: 1440, height: 900, dpr: 1, mobile: false, userAgent: null },
  { id: 'desktop', name: '1920 × 1080', group: 'laptop', width: 1920, height: 1080, dpr: 1, mobile: false, userAgent: null },
];

export const COLOR_SCHEMES = ['system', 'light', 'dark'] as const;
export const NETWORKS = ['online', 'fast4g', 'slow3g', 'offline'] as const;
export const CPU_RATES = [1, 4, 6] as const;
/** Largest custom viewport side. */
export const MAX_VIEWPORT = 4000;
export const MIN_VIEWPORT = 200;

/** Network conditions of `NETWORKS` (DevTools presets: latency ms, throughput bytes/s). */
export const NETWORK_CONDITIONS: Record<(typeof NETWORKS)[number], { offline: boolean; latency: number; download: number; upload: number }> = {
  online: { offline: false, latency: 0, download: -1, upload: -1 },
  fast4g: { offline: false, latency: 60, download: (9 * 1024 * 1024) / 8, upload: (1.5 * 1024 * 1024) / 8 },
  slow3g: { offline: false, latency: 400, download: (400 * 1024) / 8, upload: (400 * 1024) / 8 },
  offline: { offline: true, latency: 0, download: -1, upload: -1 },
};

/** What the page is emulated as: viewport, color scheme, network, CPU. */
export interface Emulation {
  /** `responsive`: the page fills the panel; a `DEVICES` id; or `custom` with `width`/`height`. */
  device: string;
  width: number;
  height: number;
  landscape: boolean;
  colorScheme: (typeof COLOR_SCHEMES)[number];
  network: (typeof NETWORKS)[number];
  cpu: (typeof CPU_RATES)[number];
}

export const DEFAULT_EMULATION: Readonly<Emulation> = Object.freeze({ device: 'responsive', width: 1280, height: 800, landscape: false, colorScheme: 'system', network: 'online', cpu: 1 });

/** The viewport an emulation asks for, or null for `responsive` (the page fills the view). */
export function emulatedViewport(e: Emulation): { width: number; height: number; dpr: number; mobile: boolean; userAgent: string | null } | null {
  if (e.device === 'responsive') return null;
  const def = DEVICES.find((d) => d.id === e.device);
  const base = def ?? { width: e.width, height: e.height, dpr: 1, mobile: false, userAgent: null };
  const [width, height] = e.landscape ? [base.height, base.width] : [base.width, base.height];
  return { width, height, dpr: base.dpr, mobile: base.mobile, userAgent: base.userAgent };
}

/** Space the panel keeps around an emulated device and for its size label (px). */
const DEVICE_PAD = 16;
const DEVICE_LABEL = 24;

/**
 * Where an emulated page goes inside the panel's page area: centered, shrunk to fit, never enlarged.
 * @param area The page area (window coordinates).
 * @param size The emulated viewport.
 * @returns The view rectangle and the scale of the page in it.
 */
export function fitDevice(area: Rect, size: { width: number; height: number }): Rect & { scale: number } {
  const scale = Math.min(1, Math.max(0.05, Math.min((area.width - 2 * DEVICE_PAD) / size.width, (area.height - DEVICE_PAD - DEVICE_LABEL) / size.height)));
  const width = Math.max(1, Math.round(size.width * scale));
  const height = Math.max(1, Math.round(size.height * scale));
  return { x: area.x + Math.round((area.width - width) / 2), y: area.y + DEVICE_PAD, width, height, scale };
}

/** A rectangle in window coordinates (CSS pixels of the app window). */
export interface Rect { x: number; y: number; width: number; height: number }

// ---- addresses ----

/**
 * Turns what the user typed in the address bar into a URL: a scheme is added (`http:` for local
 * hosts and bare ports, else `https:`); only http and https are opened, and `about:blank`.
 * @returns The URL, or null for text that is no address (nullcode has no search engine).
 */
export function normalizeAddress(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  if (text === 'about:blank') return text;
  let candidate = text;
  if (/^:\d{1,5}(\/|$)/.test(candidate)) candidate = `localhost${candidate}`;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
    const host = candidate.split(/[/?#]/)[0]!.replace(/:\d+$/, '').toLowerCase();
    const local = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.test') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[');
    if (!local && !host.includes('.')) return null;
    candidate = `${local ? 'http' : 'https'}://${candidate}`;
  }
  return isOpenableUrl(candidate) ? new URL(candidate).href : null;
}

/** Navigation targets that are history moves rather than URLs. */
export type HistoryTarget = 'back' | 'forward' | 'reload';
export const isHistoryTarget = (target: string): target is HistoryTarget => target === 'back' || target === 'forward' || target === 'reload';

/** Whether a URL is a web page: openable and not `about:blank`. */
export const isWebUrl = (raw: string): boolean => raw !== 'about:blank' && isOpenableUrl(raw);

/** Whether the browser may open a URL: http and https without credentials, and `about:blank`. */
export function isOpenableUrl(raw: string): boolean {
  if (raw === 'about:blank') return true;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password && url.hostname !== '';
}

/**
 * A URL pattern of `browser_mock` as a regular expression: `*` matches any run of characters,
 * `?` one character; everything else is literal; the whole URL must match.
 */
export function urlPattern(glob: string): RegExp {
  const body = [...glob].map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[\\^$.+()[\]{}|/-]/g, '\\$&'))).join('');
  return new RegExp(`^${body}$`);
}

// ---- keys ----

/** A key press for CDP `Input.dispatchKeyEvent`. */
export interface KeyPress {
  key: string;
  code: string;
  keyCode: number;
  /** Text the key types, '' for none (with Control, Alt or Meta held a key types nothing). */
  text: string;
  /** CDP modifier bits: Alt 1, Control 2, Meta 4, Shift 8. */
  modifiers: number;
}

const MODIFIERS: Record<string, number> = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
const NAMED: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  home: { key: 'Home', code: 'Home', keyCode: 36 },
  end: { key: 'End', code: 'End', keyCode: 35 },
  pageup: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  pagedown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};
const PUNCTUATION: Record<string, { code: string; keyCode: number }> = {
  '-': { code: 'Minus', keyCode: 189 }, '=': { code: 'Equal', keyCode: 187 }, '[': { code: 'BracketLeft', keyCode: 219 }, ']': { code: 'BracketRight', keyCode: 221 },
  ';': { code: 'Semicolon', keyCode: 186 }, "'": { code: 'Quote', keyCode: 222 }, ',': { code: 'Comma', keyCode: 188 }, '.': { code: 'Period', keyCode: 190 },
  '/': { code: 'Slash', keyCode: 191 }, '\\': { code: 'Backslash', keyCode: 220 }, '`': { code: 'Backquote', keyCode: 192 },
};

/**
 * Parses a key or combination: `Enter`, `a`, `Shift+Tab`, `Control+A`, `Meta+ArrowLeft`, `F5`.
 * @returns The key press; throws for an unknown key.
 */
export function parseKey(combo: string): KeyPress {
  const parts = combo.split('+');
  // `Control++` presses "+".
  if (combo.endsWith('++')) parts.splice(parts.length - 2, 2, '+');
  let modifiers = 0;
  for (const part of parts.slice(0, -1)) {
    const bit = MODIFIERS[part.trim().toLowerCase()];
    if (bit === undefined) throw new Error(`unknown modifier "${part}"; use Shift, Control, Alt or Meta`);
    modifiers |= bit;
  }
  const name = parts.at(-1)!;
  const plain = (modifiers & 7) === 0;
  const named = NAMED[name.trim().toLowerCase()];
  if (named) return { key: named.key, code: named.code, keyCode: named.keyCode, text: plain ? (named.text ?? '') : '', modifiers };
  const f = /^f(\d{1,2})$/i.exec(name);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 12) return { key: `F${f[1]}`, code: `F${f[1]}`, keyCode: 111 + Number(f[1]), text: '', modifiers };
  if ([...name].length !== 1) throw new Error(`unknown key "${name}"`);
  const shift = (modifiers & 8) !== 0;
  if (/^[a-z]$/i.test(name)) {
    const upper = name.toUpperCase();
    const key = shift ? upper : name.toLowerCase() === name ? name : upper;
    return { key, code: `Key${upper}`, keyCode: upper.charCodeAt(0), text: plain ? key : '', modifiers };
  }
  if (/^\d$/.test(name)) return { key: name, code: `Digit${name}`, keyCode: name.charCodeAt(0), text: plain ? name : '', modifiers };
  const p = PUNCTUATION[name];
  return { key: name, code: p?.code ?? '', keyCode: p?.keyCode ?? 0, text: plain ? name : '', modifiers };
}

// ---- state for the renderer ----

/** One tab for the tab strip. */
export interface BrowserTabState {
  id: string;
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

/** A JavaScript dialog the page opened (`dialogScript`). */
export interface PageDialog {
  type: 'alert' | 'confirm' | 'prompt';
  /** Origin of the frame that asks (an iframe's may differ from the page's); '' when unknown. */
  origin: string;
  message: string;
  defaultPrompt: string;
}

/** A `browser_mock` rule. */
export interface MockRule {
  pattern: string;
  status: number;
  body: string;
  contentType: string;
  headers: Record<string, string>;
  delayMs: number;
  abort: boolean;
}

/** A session's browser for the panel. */
export interface BrowserState {
  tabs: BrowserTabState[];
  /** Tab shown in the panel. */
  activeTabId: string | null;
  /** Tab the agent works on. */
  agentTabId: string | null;
  /** A tool call is running. */
  agentBusy: boolean;
  /** Of the active tab. */
  emulation: Emulation;
  mocks: MockRule[];
  dialog: PageDialog | null;
  /** Element picking is on. */
  picking: boolean;
}

export const EMPTY_BROWSER_STATE: Readonly<BrowserState> = Object.freeze({ tabs: [], activeTabId: null, agentTabId: null, agentBusy: false, emulation: DEFAULT_EMULATION, mocks: [], dialog: null, picking: false });

/** An element the user picked, until it is sent or discarded. */
export interface PickedElement {
  /** Handle for the `element` prompt attachment. */
  token: string;
  /** `button.login-btn` */
  label: string;
  url: string;
}

/** Picked elements kept at most (oldest dropped). */
export const MAX_PICKED = 50;
