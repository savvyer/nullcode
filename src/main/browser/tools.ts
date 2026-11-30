/**
 * The `browser_*` tools: argument checks, which page a call goes to, and the reply text. The
 * pages and tabs come from a `ToolHost` (src/main/browser/service.ts in the app), so this module
 * has no `electron` import. Arguments come from the model and are checked here again: calls from
 * codemode scripts may not have passed pi's schema check.
 */
import { isRecord } from '../../shared/guards.ts';
import { arrayOf, bool as boolCheck, intOf, num as numCheck, obj, oneOf as oneOfCheck, str as strCheck, type Check } from '../validate.ts';
import { COLOR_SCHEMES, CPU_RATES, DEVICES, isHistoryTarget, isOpenableUrl, MAX_VIEWPORT, MIN_VIEWPORT, NETWORKS, type BrowserReply, type BrowserTool, type Emulation, type MockRule } from '../../shared/browser.ts';
import type { PageDriver } from './page.ts';

/** A tab as the tools see it. */
export interface ToolTab {
  id: string;
  page: PageDriver;
  url(): string;
  title(): string;
  emulation: Emulation;
}

/** What the tools need from the browser service, for one session. */
export interface ToolHost {
  /** The agent's tab, if it has one. */
  agentTab(): Promise<ToolTab | null>;
  /** A new tab for the agent, which has none; the panel shows it unless the user looks at another. */
  openAgentTab(): Promise<ToolTab>;
  tabs(): Array<ToolTab & { agent: boolean; shown: boolean }>;
  newTab(url: string | null): Promise<ToolTab>;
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
const refCheck = strCheck({ min: 1, max: 32 });

/** Checks a URL the agent wants opened. */
export function agentUrl(raw: string): string {
  const url = raw.trim();
  if (!isOpenableUrl(url)) throw new Error(`only http and https URLs without a user name or password can be opened: ${url.slice(0, 200)}`);
  return new URL(url).href;
}

/** `browser_emulate` arguments applied to an emulation. */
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

/** Describes an emulation in a line. */
export function describeEmulation(e: Emulation): string {
  const def = DEVICES.find((d) => d.id === e.device);
  const view = e.device === 'responsive' ? 'responsive viewport (fills the panel)' : def ? `${def.name} ${e.landscape ? def.height : def.width}×${e.landscape ? def.width : def.height}${e.landscape ? ' landscape' : ''}` : `${e.landscape ? e.height : e.width}×${e.landscape ? e.width : e.height}`;
  return `Emulating ${view}; color scheme ${e.colorScheme}; network ${e.network}; CPU ${e.cpu === 1 ? 'not throttled' : `${e.cpu}× slower`}.`;
}

/** A `browser_mock` rule from arguments. */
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

/** Describes a mock rule in a line. */
export function describeMock(r: MockRule): string {
  const what = r.abort ? 'fail' : r.status ? `answer ${r.status}${r.body ? ` with ${r.body.length} characters of ${r.contentType}` : ''}` : 'pass through';
  return `${r.pattern} → ${what}${r.delayMs ? ` after ${r.delayMs} ms` : ''}`;
}

/** A tab in a line, for the model; title and URL come from the page, so only in a reply's `page`. */
const tabLine = (t: ReturnType<ToolHost['tabs']>[number]): string => `${t.id}${t.agent ? ' (agent)' : ''}${t.shown ? ' (shown to the user)' : ''}: ${JSON.stringify(t.title())} ${t.url()}`;

/** The user's tabs by id, without page text (this goes into reply text and errors, which are not wrapped as untrusted). */
const tabIds = (tabs: ReturnType<ToolHost['tabs']>): string => tabs.map((t) => `${t.id}${t.shown ? ' (shown to the user)' : ''}`).join(', ');

/**
 * The agent's tab. The user's tabs are never taken without a `browser_tabs select`, so the error
 * names them: the model can select one when the user asked it to work there.
 */
async function ownTab(host: ToolHost): Promise<ToolTab> {
  const own = await host.agentTab();
  if (own) return own;
  const tabs = host.tabs();
  throw new Error(tabs.length
    ? `you have no tab; the user's tabs: ${tabIds(tabs)} (browser_tabs list shows their pages). If the user asked you to work in one, call browser_tabs select; otherwise browser_navigate opens your own.`
    : 'no page is open; call browser_navigate first');
}

/** The agent's tab, or a new one; a new one's note names the user's tabs, as `ownTab` does. */
async function ownOrNewTab(host: ToolHost): Promise<{ tab: ToolTab; note: string }> {
  const own = await host.agentTab();
  if (own) return { tab: own, note: '' };
  const tabs = host.tabs();
  const tab = await host.openAgentTab();
  return { tab, note: tabs.length ? `Opened your own tab ${tab.id}. The user's tabs: ${tabIds(tabs)} (browser_tabs list shows their pages).` : '' };
}

const ok = (text: string, page?: string): BrowserReply => (page ? { ok: true, text, page } : { ok: true, text });

/** Appends the snapshot an action asked for. */
async function withSnapshot(tab: ToolTab, args: Args, note: string, done: string): Promise<BrowserReply> {
  const text = [note, done].filter(Boolean).join('\n');
  if (!bool(args, 'snapshot')) return ok(text);
  return ok(`${text}\nSnapshot of ${tab.url()}:`, await tab.page.snapshot());
}

/**
 * Runs one tool call.
 * @param host The session's browser.
 * @param tool Tool name.
 * @param args The model's arguments.
 * @param images The model accepts images.
 * @returns The reply; failures are thrown.
 */
export async function runTool(host: ToolHost, tool: BrowserTool, args: Args, images: boolean): Promise<BrowserReply> {
  switch (tool) {
    case 'browser_tabs': {
      const action = oneOf(args, 'action', ['list', 'new', 'select', 'close'] as const) ?? 'list';
      if (action === 'new') {
        const raw = str(args, 'url', { max: 4096 });
        const tab = await host.newTab(raw ? agentUrl(raw) : null);
        return ok(`Opened tab ${tab.id}; it is your tab now.`, `title: ${tab.title()}\nurl: ${tab.url()}`);
      }
      if (action === 'select') {
        const tab = host.selectTab(str(args, 'tab', { required: true, max: 32 })!);
        return ok(`Tab ${tab.id} is your tab now.`, `title: ${tab.title()}\nurl: ${tab.url()}`);
      }
      if (action === 'close') {
        const id = str(args, 'tab', { required: true, max: 32 })!;
        host.closeTab(id);
        return ok(`Closed tab ${id}.`);
      }
      const tabs = host.tabs();
      if (!tabs.length) return ok('No tabs are open.');
      return ok(`${tabs.length} tab${tabs.length > 1 ? 's' : ''}:`, tabs.map(tabLine).join('\n'));
    }
    case 'browser_navigate': {
      const raw = str(args, 'url', { required: true, max: 4096 })!.trim();
      const target = isHistoryTarget(raw) ? raw : agentUrl(raw);
      const { tab, note: opened } = isHistoryTarget(target) ? { tab: await ownTab(host), note: '' } : await ownOrNewTab(host);
      const note = await tab.page.navigate(target);
      const status = tab.page.documentStatus();
      return ok([opened, `Now at ${tab.url()}${status !== null ? ` (HTTP ${status})` : ''}.`, note].filter(Boolean).join(' '), `title: ${tab.title()}`);
    }
    case 'browser_snapshot': {
      const tab = await ownTab(host);
      return ok(`Snapshot of ${tab.url()}:`, await tab.page.snapshot());
    }
    case 'browser_click':
    case 'browser_hover': {
      const tab = await ownTab(host);
      const ref = str(args, 'ref', { required: true, max: 32 })!;
      const button = oneOf(args, 'button', ['left', 'right', 'middle'] as const);
      const note = await tab.page.click(ref, { double: bool(args, 'double'), ...(button ? { button } : {}), hoverOnly: tool === 'browser_hover' });
      return withSnapshot(tab, args, note, tool === 'browser_hover' ? `Hovered ${ref}.` : `Clicked ${ref}.`);
    }
    case 'browser_type': {
      const tab = await ownTab(host);
      const ref = str(args, 'ref', { required: true, max: 32 })!;
      const text = str(args, 'text', { required: true, max: 100_000 })!;
      const note = await tab.page.type(ref, text, bool(args, 'clear'), bool(args, 'submit'));
      return withSnapshot(tab, args, note, `Typed ${text.length} characters into ${ref}.`);
    }
    case 'browser_fill_form': {
      const tab = await ownTab(host);
      const list = arg(args, 'fields', arrayOf(obj({ ref: refCheck, value: strCheck({ max: 100_000 }) }), 50)) ?? [];
      if (!list.length) throw new Error('fields must list at least one {ref, value}');
      const note = await tab.page.fill(list);
      return withSnapshot(tab, args, note, `Filled ${list.length} field${list.length > 1 ? 's' : ''}.`);
    }
    case 'browser_select': {
      const tab = await ownTab(host);
      const values = arg(args, 'values', arrayOf(strCheck({ max: 1000 }), 50)) ?? [];
      if (!values.length) throw new Error('values must list at least one option');
      const note = await tab.page.select(str(args, 'ref', { required: true, max: 32 })!, values);
      return withSnapshot(tab, args, '', note);
    }
    case 'browser_press': {
      const tab = await ownTab(host);
      const key = str(args, 'key', { required: true, max: 40 })!;
      const note = await tab.page.press(key);
      return withSnapshot(tab, args, note, `Pressed ${key}.`);
    }
    case 'browser_dialog': {
      const tab = await ownTab(host);
      return ok(await tab.page.answerDialog(bool(args, 'accept'), str(args, 'text', { max: 10_000 })));
    }
    case 'browser_wait': {
      const tab = await ownTab(host);
      const text = str(args, 'text', { max: 1000 });
      const gone = str(args, 'gone', { max: 1000 });
      if (!text && !gone) throw new Error('give text or gone');
      const seconds = num(args, 'timeout', 0.1, 30) ?? 10;
      return ok(await tab.page.wait({ ...(text ? { text } : {}), ...(gone ? { gone } : {}), timeoutMs: Math.round(seconds * 1000) }));
    }
    case 'browser_screenshot': {
      const tab = await ownTab(host);
      if (!images) return ok('The current model does not accept images; use browser_snapshot to read the page.');
      const ref = str(args, 'ref', { max: 32 });
      const shot = await tab.page.screenshot({ ...(ref ? { ref } : {}), fullPage: bool(args, 'fullPage') });
      const file = await host.writeImage(shot.data, shot.mimeType);
      return { ok: true, text: [`Screenshot of ${ref ?? (bool(args, 'fullPage') ? 'the whole page' : 'the viewport')} at ${tab.url()}.`, shot.note].filter(Boolean).join(' '), image: { file, mimeType: shot.mimeType } };
    }
    case 'browser_console': {
      const tab = await ownTab(host);
      const all = bool(args, 'all');
      const text = tab.page.console(all, oneOf(args, 'level', ['all', 'error', 'warning'] as const) ?? 'all');
      return text ? ok(`Console of ${tab.url()}${all ? '' : ' since the last call'}:`, text) : ok(`No console messages${all ? '' : ' since the last call'}.`);
    }
    case 'browser_network': {
      const tab = await ownTab(host);
      const id = str(args, 'id', { max: 64 });
      if (id) return ok(`Request ${id}:`, await tab.page.request(id));
      const text = tab.page.network(str(args, 'filter', { max: 500 }) ?? '', bool(args, 'failed'), bool(args, 'all'));
      return text ? ok(`Requests of ${tab.url()} since it loaded (details with id):`, text) : ok('No matching requests since the page loaded.');
    }
    case 'browser_evaluate': {
      const tab = await ownTab(host);
      const result = await tab.page.evaluate(str(args, 'expression', { required: true, max: 100_000 })!);
      // A dialog the expression opened: the driver's note, not page text.
      return tab.page.dialog ? ok(result) : ok('Result:', result);
    }
    case 'browser_emulate': {
      const { tab, note } = await ownOrNewTab(host);
      const next = emulationPatch(tab.emulation, args);
      await host.emulate(tab, next);
      return ok([note, describeEmulation(next)].filter(Boolean).join(' '));
    }
    case 'browser_mock': {
      const tab = await ownTab(host);
      const action = oneOf(args, 'action', ['add', 'remove', 'list'] as const) ?? 'list';
      let rules = tab.page.mocks;
      if (action === 'add') {
        const rule = mockRule(args);
        rules = [...rules.filter((r) => r.pattern !== rule.pattern), rule];
        await tab.page.setMocks(rules);
      } else if (action === 'remove') {
        const pattern = str(args, 'pattern', { max: 2000 });
        rules = pattern ? rules.filter((r) => r.pattern !== pattern) : [];
        await tab.page.setMocks(rules);
      }
      return ok(rules.length ? `Active mocks of tab ${tab.id}:\n${rules.map(describeMock).join('\n')}` : `No mocks are active on tab ${tab.id}.`);
    }
    case 'browser_cookies': {
      const action = oneOf(args, 'action', ['list', 'set', 'delete', 'clear'] as const) ?? 'list';
      if (action === 'clear') {
        await host.cookies.clear();
        return ok('Deleted every cookie of the built-in browser.');
      }
      const rawUrl = str(args, 'url', { max: 4096 });
      const domain = str(args, 'domain', { max: 255 });
      if (action === 'list') {
        const list = await host.cookies.list({ ...(rawUrl ? { url: agentUrl(rawUrl) } : {}), ...(domain ? { domain } : {}) });
        if (!list.length) return ok('No cookies.');
        return ok(`${list.length} cookie${list.length > 1 ? 's' : ''}:`, list.map((c) => `${c.name}=${c.value.length > 200 ? `${c.value.slice(0, 200)}…` : c.value}; domain=${c.domain ?? ''}; path=${c.path ?? '/'}${c.httpOnly ? '; httpOnly' : ''}${c.secure ? '; secure' : ''}${c.session || !c.expirationDate ? '; session' : `; expires=${new Date(c.expirationDate * 1000).toISOString()}`}`).join('\n'));
      }
      const url = rawUrl ? agentUrl(rawUrl) : (await ownTab(host).then((t) => t.url(), () => '')) || '';
      if (!isOpenableUrl(url) || url === 'about:blank') throw new Error('give the url the cookie belongs to');
      const name = str(args, 'name', { required: true, max: 4096 })!;
      if (action === 'delete') {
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
      tool satisfies never;
      throw new Error(`unknown tool ${String(tool)}`);
  }
}
