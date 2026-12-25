/**
 * The pages and tabs come from a `ToolHost` (src/main/browser/service.ts in the app), so this
 * module has no `electron` import. Arguments come from the model and are checked only here: the
 * `browser` tool's schema leaves `args` open (pi-package/extensions/browser.ts).
 */
import { setTimeout as delay } from 'node:timers/promises';
import { errorMessage } from '../../shared/errors.ts';
import { isRecord } from '../../shared/guards.ts';
import { arrayOf, bool as boolCheck, intOf, num as numCheck, obj, oneOf as oneOfCheck, str as strCheck, type Check } from '../validate.ts';
import { COLOR_SCHEMES, CPU_RATES, DEVICES, emulatedViewport, isHistoryTarget, isOpenableUrl, isWebUrl, MAX_VIEWPORT, MIN_VIEWPORT, NETWORKS, type BrowserReply, type BrowserAction, type Emulation, type MockRule } from '../../shared/browser.ts';
import { actionDef } from '../../shared/browser-actions.ts';
import type { PageDriver } from './page.ts';

export interface ToolTab {
  id: string;
  page: PageDriver;
  url(): string;
  title(): string;
  emulation: Emulation;
}

/** What the tools need from the browser service, for one session. */
export interface ToolHost {
  agentTab(): Promise<ToolTab | null>;
  /** A new tab for the agent, which has none; the panel shows it unless the user looks at another. */
  openAgentTab(): Promise<ToolTab>;
  tabs(): Array<ToolTab & { agent: boolean; shown: boolean }>;
  /** An empty tab, now the agent's and shown. */
  newTab(): Promise<ToolTab>;
  selectTab(id: string): ToolTab;
  closeTab(id: string): void;
  /** Applies a changed emulation to a tab (view size and CDP). */
  emulate(tab: ToolTab, e: Emulation): Promise<void>;
  /** Writes a picture for the extension to read; returns the file. */
  writeImage(data: Buffer, mimeType: string): Promise<string>;
  cookies: {
    list(filter: { url?: string; domain?: string }): Promise<Array<{ name: string; value: string; domain?: string; path?: string; httpOnly?: boolean; secure?: boolean; expirationDate?: number; session?: boolean }>>;
    set(cookie: { url: string; name: string; value: string; domain?: string; path?: string; httpOnly?: boolean; secure?: boolean; sameSite?: 'lax' | 'strict' | 'no_restriction'; expirationDate?: number }): Promise<void>;
    remove(url: string, name: string): Promise<void>;
    clear(): Promise<void>;
  };
}

type Args = Record<string, unknown>;

/** An argument checked with a validate.ts check; null counts as absent (models send it for omitted fields). */
function arg<T>(args: Args, key: string, check: Check<T>): T | undefined {
  const v = args[key];
  return v === undefined || v === null ? undefined : check(v, key);
}

function str(args: Args, key: string, options: { required?: boolean; max: number }): string | undefined {
  const v = arg(args, key, strCheck({ max: options.max }));
  if (v === undefined && options.required) throw new Error(`${key} is required`);
  return v;
}

const bool = (args: Args, key: string): boolean => arg(args, key, boolCheck) ?? false;
const num = (args: Args, key: string, min: number, max: number): number | undefined => arg(args, key, numCheck(min, max));
const oneOf = <T extends string>(args: Args, key: string, values: readonly T[]): T | undefined => arg(args, key, oneOfCheck(values));
/** Seconds. Models often give milliseconds, as other browser tools take: from 100 on the number can only be that. */
const waitCheck: Check<number> = (value) => {
  const ms = typeof value === 'number' ? Math.round(value >= 100 ? value : value * 1000) : NaN;
  if (!(ms >= 100 && ms <= 30_000)) throw new Error('timeout is in seconds, 0.1 to 30');
  return ms;
};
const refCheck = strCheck({ min: 1, max: 32 });
const refArg = (args: Args): string => str(args, 'ref', { required: true, max: 32 })!;

export function agentUrl(raw: string): string {
  const url = raw.trim();
  if (/^file:/i.test(url)) throw new Error('file URLs cannot be opened; serve the folder over HTTP with a background command (for example python3 -m http.server 8000 --bind 127.0.0.1) and open http://localhost:8000/<file>');
  if (!isOpenableUrl(url)) throw new Error(`only http and https URLs without a user name or password can be opened: ${url.slice(0, 200)}`);
  return new URL(url).href;
}

export function emulationPatch(current: Emulation, args: Args): Emulation {
  const next: Emulation = { ...current };
  const device = str(args, 'device', { max: 40 });
  const width = num(args, 'width', MIN_VIEWPORT, MAX_VIEWPORT);
  const height = num(args, 'height', MIN_VIEWPORT, MAX_VIEWPORT);
  if (device !== undefined) {
    if (device !== 'responsive' && device !== 'custom' && !DEVICES.some((d) => d.id === device)) throw new Error(`unknown device ${device}; use responsive, custom or one of ${DEVICES.map((d) => d.id).join(', ')}`);
    next.device = device;
  } else if (width !== undefined || height !== undefined) next.device = 'custom';
  if (next.device === 'custom') {
    next.width = Math.round(width ?? current.width);
    next.height = Math.round(height ?? current.height);
  }
  if (args['landscape'] !== undefined) next.landscape = bool(args, 'landscape');
  next.colorScheme = oneOf(args, 'colorScheme', COLOR_SCHEMES) ?? next.colorScheme;
  next.network = oneOf(args, 'network', NETWORKS) ?? next.network;
  next.cpu = (arg(args, 'cpu', intOf(CPU_RATES)) as Emulation['cpu'] | undefined) ?? next.cpu;
  return next;
}

export function describeEmulation(e: Emulation): string {
  const vp = emulatedViewport(e);
  const name = DEVICES.find((d) => d.id === e.device)?.name;
  const view = !vp ? 'responsive viewport (fills the panel)' : `${name ? `${name} ` : ''}${vp.width}×${vp.height}${name && e.landscape ? ' landscape' : ''}`;
  return `Emulating ${view}; color scheme ${e.colorScheme}; network ${e.network}; CPU ${e.cpu === 1 ? 'not throttled' : `${e.cpu}× slower`}.`;
}

export function mockRule(args: Args): MockRule {
  const pattern = str(args, 'pattern', { required: true, max: 2000 })!.trim();
  if (!pattern) throw new Error('pattern is required');
  const body = str(args, 'body', { max: 1_000_000 }) ?? '';
  const abort = bool(args, 'abort');
  const delayMs = Math.round(num(args, 'delayMs', 0, 60_000) ?? 0);
  const status = Math.round(num(args, 'status', 100, 599) ?? (args['body'] !== undefined ? 200 : 0));
  if (!abort && !status && !delayMs) throw new Error('give status or body, abort, or delayMs');
  const raw = args['headers'];
  const headers: Record<string, string> = {};
  if (raw !== undefined && raw !== null) {
    if (!isRecord(raw)) throw new Error('headers must be an object of strings');
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,100}$/.test(k)) throw new Error(`header ${k} must be a valid name with a string value`);
      headers[k] = v;
    }
  }
  const trimmed = body.trimStart();
  const contentType = str(args, 'contentType', { max: 200 }) ?? (trimmed.startsWith('{') || trimmed.startsWith('[') ? 'application/json' : 'text/plain; charset=utf-8');
  return { pattern, status, body, contentType, headers, delayMs, abort };
}

export function describeMock(r: MockRule): string {
  const what = r.abort ? 'fail' : r.status ? `answer ${r.status}${r.body ? ` with ${r.body.length} characters of ${r.contentType}` : ''}` : 'pass through';
  return `${r.pattern} → ${what}${r.delayMs ? ` after ${r.delayMs} ms` : ''}`;
}

/** A tab in a line, for the model; title and URL come from the page, so only in a reply's `page`. */
const tabLine = (t: ReturnType<ToolHost['tabs']>[number]): string => `${t.id}${t.agent ? ' (agent)' : ''}${t.shown ? ' (shown to the user)' : ''}: ${JSON.stringify(t.title())} ${t.url()}`;

/** The user's tabs by id, without page text (this goes into reply text and errors, which are not wrapped as untrusted). */
const tabIds = (tabs: ReturnType<ToolHost['tabs']>): string => tabs.map((t) => `${t.id}${t.shown ? ' (shown to the user)' : ''}`).join(', ');

/**
 * The agent's tab. The user's tabs are never taken without a `tabs` select, so the error
 * names them: the model can select one when the user asked it to work there.
 */
async function ownTab(host: ToolHost): Promise<ToolTab> {
  const own = await host.agentTab();
  if (own) return own;
  const tabs = host.tabs();
  throw new Error(tabs.length
    ? `you have no tab; the user's tabs: ${tabIds(tabs)} (the tabs action lists their pages). If the user asked you to work in one, select it with the tabs action; otherwise navigate opens your own.`
    : 'no page is open; navigate first');
}

/** The agent's tab, or a new one; a new one's note names the user's tabs, as `ownTab` does. */
async function ownOrNewTab(host: ToolHost): Promise<{ tab: ToolTab; note: string }> {
  const own = await host.agentTab();
  if (own) return { tab: own, note: '' };
  const tabs = host.tabs();
  const tab = await host.openAgentTab();
  return { tab, note: tabs.length ? `Opened your own tab ${tab.id}. The user's tabs: ${tabIds(tabs)} (the tabs action lists their pages).` : '' };
}

const ok = (text: string, page?: string): BrowserReply => (page ? { ok: true, text, page } : { ok: true, text });

async function goTo(tab: ToolTab, target: string, opened: string): Promise<BrowserReply> {
  const note = await tab.page.navigate(target);
  const status = tab.page.documentStatus();
  return ok([opened, `Now at ${tab.url()}${status !== null ? ` (HTTP ${status})` : ''}.`, note].filter(Boolean).join(' '), `title: ${tab.title()}`);
}

async function withSnapshot(tab: ToolTab, args: Args, note: string, done: string): Promise<BrowserReply> {
  const text = [note, done].filter(Boolean).join('\n');
  if (!bool(args, 'snapshot')) return ok(text);
  return ok(`${text}\nSnapshot of ${tab.url()}:`, await tab.page.snapshot());
}

/**
 * @param images The model accepts images.
 * @returns The reply; failures are thrown.
 */
export async function runTool(host: ToolHost, action: BrowserAction, args: Args, images: boolean): Promise<BrowserReply> {
  const def = actionDef(action);
  const known = { ...def?.required, ...def?.optional };
  // An argument that is ignored looks like success to the model: a misspelt one is refused instead.
  for (const key of Object.keys(args)) if (!Object.hasOwn(known, key)) throw new Error(`unknown argument ${key}`);
  for (const key of Object.keys(def?.required ?? {})) if (args[key] === undefined || args[key] === null) throw new Error(`${key} is required`);
  switch (action) {
    case 'tabs': {
      const given = oneOf(args, 'action', ['list', 'new', 'select', 'close'] as const);
      if (!given && args['tab']) throw new Error('give action select or close with tab');
      const op = given ?? (args['url'] ? 'new' : 'list');
      if (op === 'new') {
        const raw = str(args, 'url', { max: 4096 });
        const url = raw ? agentUrl(raw) : null;
        const tab = await host.newTab();
        const opened = `Opened tab ${tab.id}; it is your tab now.`;
        if (!url) return ok(opened);
        try {
          return await goTo(tab, url, opened);
        } catch (error) {
          throw new Error(`${opened} The page did not open: ${errorMessage(error)}`);
        }
      }
      if (op === 'select') {
        const tab = host.selectTab(str(args, 'tab', { required: true, max: 32 })!);
        return ok(`Tab ${tab.id} is your tab now.`, `title: ${tab.title()}\nurl: ${tab.url()}`);
      }
      if (op === 'close') {
        const id = str(args, 'tab', { required: true, max: 32 })!;
        host.closeTab(id);
        return ok(`Closed tab ${id}.`);
      }
      const tabs = host.tabs();
      if (!tabs.length) return ok('No tabs are open.');
      return ok(`${tabs.length} tab${tabs.length > 1 ? 's' : ''}:`, tabs.map(tabLine).join('\n'));
    }
    case 'navigate': {
      const raw = str(args, 'url', { required: true, max: 4096 })!.trim();
      const target = isHistoryTarget(raw) ? raw : agentUrl(raw);
      const { tab, note: opened } = isHistoryTarget(target) ? { tab: await ownTab(host), note: '' } : await ownOrNewTab(host);
      return goTo(tab, target, opened);
    }
    case 'snapshot': {
      const tab = await ownTab(host);
      return ok(`Snapshot of ${tab.url()}:`, await tab.page.snapshot());
    }
    case 'click':
    case 'hover': {
      const tab = await ownTab(host);
      const ref = refArg(args);
      const button = oneOf(args, 'button', ['left', 'right', 'middle'] as const);
      const note = await tab.page.click(ref, { double: bool(args, 'double'), ...(button ? { button } : {}), hoverOnly: action === 'hover' });
      return withSnapshot(tab, args, note, action === 'hover' ? `Hovered ${ref}.` : `Clicked ${ref}.`);
    }
    case 'type': {
      const tab = await ownTab(host);
      const ref = refArg(args);
      const text = str(args, 'text', { required: true, max: 100_000 })!;
      const note = await tab.page.type(ref, text, bool(args, 'clear'), bool(args, 'submit'));
      return withSnapshot(tab, args, note, `Typed ${text.length} characters into ${ref}.`);
    }
    case 'fill_form': {
      const tab = await ownTab(host);
      const list = arg(args, 'fields', arrayOf(obj({ ref: refCheck, value: strCheck({ max: 100_000 }) }), 50)) ?? [];
      if (!list.length) throw new Error('fields must list at least one {ref, value}');
      const note = await tab.page.fill(list);
      return withSnapshot(tab, args, note, `Filled ${list.length} field${list.length > 1 ? 's' : ''}.`);
    }
    case 'select': {
      const tab = await ownTab(host);
      const values = arg(args, 'values', arrayOf(strCheck({ max: 1000 }), 50)) ?? [];
      if (!values.length) throw new Error('values must list at least one option');
      const note = await tab.page.select(refArg(args), values);
      return withSnapshot(tab, args, '', note);
    }
    case 'press': {
      const tab = await ownTab(host);
      const key = str(args, 'key', { required: true, max: 40 })!;
      const note = await tab.page.press(key);
      return withSnapshot(tab, args, note, `Pressed ${key}.`);
    }
    case 'dialog': {
      const tab = await ownTab(host);
      return ok(await tab.page.answerDialog(bool(args, 'accept'), str(args, 'text', { max: 10_000 })));
    }
    case 'wait': {
      const text = str(args, 'text', { max: 1000 });
      const gone = str(args, 'gone', { max: 1000 });
      const timeoutMs = arg(args, 'timeout', waitCheck);
      if (!text && !gone) {
        if (timeoutMs === undefined) throw new Error('give text, gone or timeout');
        // Without a tab too: scripts have no other timer, and may pause for a server before they navigate.
        const page = (await host.agentTab())?.page;
        if (page) return ok(await page.pause(timeoutMs));
        await delay(timeoutMs);
        return ok(`Waited ${timeoutMs / 1000} s.`);
      }
      const tab = await ownTab(host);
      return ok(await tab.page.wait({ ...(text ? { text } : {}), ...(gone ? { gone } : {}), timeoutMs: timeoutMs ?? 10_000 }));
    }
    case 'screenshot': {
      const tab = await ownTab(host);
      if (!images) return ok('No screenshot was taken: the current model does not accept images. Use the snapshot action to read the page, or evaluate to measure it.');
      const ref = str(args, 'ref', { max: 32 });
      const shot = await tab.page.screenshot({ ...(ref ? { ref } : {}), fullPage: bool(args, 'fullPage') });
      const file = await host.writeImage(shot.data, shot.mimeType);
      return { ok: true, text: [`Screenshot of ${ref ?? (bool(args, 'fullPage') ? 'the whole page' : 'the viewport')} at ${tab.url()}.`, shot.note].filter(Boolean).join(' '), image: { file, mimeType: shot.mimeType } };
    }
    case 'console': {
      const tab = await ownTab(host);
      const all = bool(args, 'all');
      const text = tab.page.console(all, oneOf(args, 'level', ['all', 'error', 'warning'] as const) ?? 'all');
      return text ? ok(`Console of ${tab.url()}${all ? '' : ' since the last call'}:`, text) : ok(`No console messages${all ? '' : ' since the last call'}.`);
    }
    case 'network': {
      const tab = await ownTab(host);
      const id = str(args, 'id', { max: 64 });
      if (id) return ok(`Request ${id}:`, await tab.page.request(id));
      const text = tab.page.network(str(args, 'filter', { max: 500 }) ?? '', bool(args, 'failed'), bool(args, 'all'));
      return text ? ok(`Requests of ${tab.url()} since it loaded (details with id):`, text) : ok('No matching requests since the page loaded.');
    }
    case 'evaluate': {
      const tab = await ownTab(host);
      const result = await tab.page.evaluate(str(args, 'expression', { required: true, max: 100_000 })!);
      // A dialog the expression opened: the driver's note, not page text.
      return tab.page.dialog ? ok(result) : ok('Result:', result);
    }
    case 'emulate': {
      const { tab, note } = await ownOrNewTab(host);
      const next = emulationPatch(tab.emulation, args);
      await host.emulate(tab, next);
      return ok([note, describeEmulation(next)].filter(Boolean).join(' '));
    }
    case 'mock': {
      const tab = await ownTab(host);
      const op = oneOf(args, 'action', ['add', 'remove', 'list'] as const);
      let rules = tab.page.mocks;
      if (op === 'add') {
        const rule = mockRule(args);
        rules = [...rules.filter((r) => r.pattern !== rule.pattern), rule];
        await tab.page.setMocks(rules);
      } else if (op === 'remove') {
        const pattern = str(args, 'pattern', { max: 2000 });
        rules = pattern ? rules.filter((r) => r.pattern !== pattern) : [];
        await tab.page.setMocks(rules);
      }
      return ok(rules.length ? `Active mocks of tab ${tab.id}:\n${rules.map(describeMock).join('\n')}` : `No mocks are active on tab ${tab.id}.`);
    }
    case 'cookies': {
      const op = oneOf(args, 'action', ['list', 'set', 'delete', 'clear'] as const);
      if (op === 'clear') {
        await host.cookies.clear();
        return ok('Deleted every cookie of the built-in browser.');
      }
      const rawUrl = str(args, 'url', { max: 4096 });
      const domain = str(args, 'domain', { max: 255 });
      if (op === 'list') {
        const list = await host.cookies.list({ ...(rawUrl ? { url: agentUrl(rawUrl) } : {}), ...(domain ? { domain } : {}) });
        if (!list.length) return ok('No cookies.');
        return ok(`${list.length} cookie${list.length > 1 ? 's' : ''}:`, list.map((c) => `${c.name}=${c.value.length > 200 ? `${c.value.slice(0, 200)}…` : c.value}; domain=${c.domain ?? ''}; path=${c.path ?? '/'}${c.httpOnly ? '; httpOnly' : ''}${c.secure ? '; secure' : ''}${c.session || !c.expirationDate ? '; session' : `; expires=${new Date(c.expirationDate * 1000).toISOString()}`}`).join('\n'));
      }
      const url = rawUrl ? agentUrl(rawUrl) : (await ownTab(host).then((t) => t.url(), () => '')) || '';
      if (!isWebUrl(url)) throw new Error('give the url the cookie belongs to');
      const name = str(args, 'name', { required: true, max: 4096 })!;
      if (op === 'delete') {
        await host.cookies.remove(url, name);
        return ok(`Deleted cookie ${name} of ${url}.`);
      }
      const expires = num(args, 'expires', 0, 1e11);
      const sameSite = oneOf(args, 'sameSite', ['lax', 'strict', 'no_restriction'] as const);
      const p = str(args, 'path', { max: 1024 });
      await host.cookies.set({ url, name, value: str(args, 'value', { max: 4096 }) ?? '', ...(domain ? { domain } : {}), ...(p ? { path: p } : {}), httpOnly: bool(args, 'httpOnly'), secure: bool(args, 'secure'), ...(sameSite ? { sameSite } : {}), ...(expires !== undefined ? { expirationDate: expires } : {}) });
      return ok(`Set cookie ${name} for ${url}.`);
    }
    default:
      action satisfies never;
      throw new Error(`unknown action ${String(action)}`);
  }
}
