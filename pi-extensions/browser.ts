/**
 * The `browser` tool, which drives the app's built-in browser (src/shared/browser.ts). The pages
 * live in the main process; this extension only carries calls there and replies back.
 *
 * - Registers nothing unless the app set `NULLCODE_BROWSER=1` (Agent setting `browserTools`).
 *   Project sessions only: chats have an allowlist of tools, and subagents do not load it.
 * - One tool with an `action`, not a tool per action: the declarations of 18 tools were 40% of a
 *   session's first request. The description gives each action one usage line; the long texts are
 *   what `help` returns, and a failed action's error repeats its usage line.
 * - A call is a `browser` event (`ctx.ui.notify`); the reply comes as the command
 *   `/nc-browser-reply <nonce> <id> <encoded reply>`. A screenshot travels as a file the main
 *   process wrote, read and deleted here.
 * - Text taken from the page is untrusted: it is wrapped in a tag with a random nonce.
 */
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { BROWSER_ACTIONS, BROWSER_CHANNEL, BROWSER_ENV, BROWSER_REPLY_COMMAND, COLOR_SCHEMES, CPU_RATES, DEVICES, MAX_VIEWPORT, MIN_VIEWPORT, NETWORKS, isBrowserReply, type BrowserAction, type BrowserReply } from '../src/shared/browser.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../src/shared/extension-rpc.ts';
import { isRecord } from '../src/shared/guards.ts';
import { wrapUntrusted } from '../src/shared/web.ts';

/** A call waits this long for the main process (wait and navigation have their own shorter limits there). */
const REQUEST_TIMEOUT_MS = 120_000;

/** An argument as [type as the usage line shows it, description for `help`]. */
type Arg = readonly [type: string, description?: string];
interface ActionDef { name: BrowserAction; description: string; required?: Record<string, Arg>; optional?: Record<string, Arg> }

const ref: Arg = ['string', 'Ref from snapshot.'];
const snapshot: Arg = ['boolean', 'Also return a new snapshot.'];
const viewport: Arg = ['integer', `${MIN_VIEWPORT} to ${MAX_VIEWPORT}.`];

/**
 * The arguments are checked in the main process (src/main/browser/tools.ts), not by pi: the
 * tool's schema leaves `args` open, so these only describe them to the model.
 */
export const ACTION_DEFS: readonly ActionDef[] = [
  {
    name: 'tabs',
    description: 'Tabs of the built-in browser, which the user sees in the app. The other actions work on your tab, marked "agent"; a tab you open or select becomes yours. The list also shows the tabs the user opened; select one when the user asks you to work in it.',
    required: { action: ['list|new|select|close'] },
    optional: { url: ['string', 'For new.'], tab: ['string', 'Tab id, for select and close.'] },
  },
  {
    name: 'navigate',
    description: 'Open an http(s) URL (local dev servers too) in your tab, or go back, forward, reload. Opens a new tab if you have none, never one the user opened (tabs select takes those). Waits for the load (at most 30 s); returns the final URL, HTTP status and title.',
    required: { url: ['string', 'URL, or back, forward, reload.'] },
  },
  {
    name: 'snapshot',
    description: 'The page as an accessibility tree in text: role, name, states, value and a ref (e12) per element. Take one before acting: the element actions need its refs, which work while their element exists. Prefer it to a screenshot for finding and reading things. After the page changes, take a new one, or pass snapshot: true to the action. Iframe content is left out.',
  },
  {
    name: 'click',
    description: 'Scroll an element into view and click its center with a real mouse event (a tap when emulating a phone or tablet). If another element covers that point, it gets the click; the reply says so.',
    required: { ref },
    optional: { double: ['boolean', 'Double-click.'], button: ['left|right|middle'], snapshot },
  },
  {
    name: 'hover',
    description: 'Move the mouse over an element (menus, tooltips).',
    required: { ref },
    optional: { snapshot },
  },
  {
    name: 'type',
    description: 'Focus an editable element and insert text (input events, no key events; for keys use press).',
    required: { ref, text: ['string'] },
    optional: { clear: ['boolean', 'Replace the content.'], submit: ['boolean', 'Press Enter after.'], snapshot },
  },
  {
    name: 'fill_form',
    description: 'Fill several fields: text fields get value in place of their content, selects the option with that value or label, checkboxes "true" or "false", radios only "true" (set another option to change it).',
    required: { fields: ['[{ref,value}]', 'At most 50; ref and value are strings.'] },
    optional: { snapshot },
  },
  {
    name: 'select',
    description: 'Select options of a <select> by value or label; several only in a multiple select.',
    required: { ref, values: ['string[]'] },
    optional: { snapshot },
  },
  {
    name: 'press',
    description: 'Press a key or combination in the focused element: Enter, Escape, Tab, ArrowDown, F5, a, Shift+Tab, Control+A, Meta+ArrowLeft.',
    required: { key: ['string'] },
    optional: { snapshot },
  },
  {
    name: 'dialog',
    description: 'Answer the alert, confirm or prompt the page opened; until then, other actions on the page fail.',
    required: { accept: ['boolean'] },
    optional: { text: ['string', 'For a prompt; default: its default text.'] },
  },
  {
    name: 'wait',
    description: 'Wait until the page shows text and/or a ref or text is gone.',
    optional: { text: ['string', 'Must appear.'], gone: ['string', 'Ref or text that must go.'], timeout: ['number', 'Seconds, 0.1 to 30; default 10.'] },
  },
  {
    name: 'screenshot',
    description: 'A picture of the viewport, the whole page (fullPage, top 10000 px) or one element, for layout and visual checks; not for finding things.',
    optional: { ref: ['string', 'Only this element.'], fullPage: ['boolean'] },
  },
  {
    name: 'console',
    description: 'Console messages and uncaught errors of your tab since the last call (all: every kept one, across loads).',
    optional: { all: ['boolean'], level: ['all|error|warning', 'warning includes errors. Default all.'] },
  },
  {
    name: 'network',
    description: 'Requests of your tab since the page loaded: id, method, URL, status, type. Static files (images, fonts, styles, scripts) only with all. With id: headers and response body of one request.',
    optional: { filter: ['string', 'Substring of the URL.'], failed: ['boolean', 'Only failures and statuses >= 400.'], all: ['boolean'], id: ['string'] },
  },
  {
    name: 'evaluate',
    description: 'Run a JavaScript expression in the page; returns its value as JSON, a promise awaited. No top-level await: wrap code in (async () => {...})(). For what other actions do not cover: app state, storage, computed styles.',
    required: { expression: ['string'] },
  },
  {
    name: 'emulate',
    description: 'Emulate a device or viewport, color scheme, network and CPU for your tab; omitted fields stay. Phones and tablets get touch input.',
    optional: {
      device: ['string', `responsive (fills the panel), custom (width, height), ${DEVICES.map((d) => d.id).join(', ')}.`],
      width: viewport,
      height: viewport,
      landscape: ['boolean'],
      colorScheme: [COLOR_SCHEMES.join('|')],
      network: [NETWORKS.join('|')],
      cpu: [CPU_RATES.join('|'), 'Slowdown factor.'],
    },
  },
  {
    name: 'mock',
    description: 'Replace responses to your tab\'s requests to test error, empty and slow states. add: matching requests get status, body and headers, or fail with abort, after delayMs; delayMs alone delays the real response; same pattern replaces. remove: pattern, or all. The user sees active mocks.',
    required: { action: ['add|remove|list'] },
    optional: {
      pattern: ['string', 'Whole URL, * and ? wildcards: "*/api/orders*".'],
      status: ['integer', '100 to 599; default 200 with body.'],
      body: ['string'],
      contentType: ['string', 'Default: JSON if body starts with { or [, else text.'],
      headers: ['object', 'Header names to string values.'],
      delayMs: ['integer', 'At most 60000.'],
      abort: ['boolean'],
    },
  },
  {
    name: 'cookies',
    description: 'Cookies of the built-in browser, httpOnly too: list (all, or by url or domain), set, delete (by name), clear (all). url defaults to your tab\'s page for set and delete. Shared by all sessions, in memory until the app quits.',
    required: { action: ['list|set|delete|clear'] },
    optional: {
      url: ['string'],
      domain: ['string'],
      name: ['string'],
      value: ['string'],
      path: ['string'],
      httpOnly: ['boolean'],
      secure: ['boolean'],
      sameSite: ['lax|strict|no_restriction'],
      expires: ['number', 'Unix time in seconds; omitted: a session cookie.'],
    },
  },
];

const HELP_USAGE = 'help [action:string]';

/** `click ref:string [double:boolean] [button:left|right|middle] [snapshot:boolean]` */
export function usage(def: ActionDef): string {
  const required = Object.entries(def.required ?? {}).map(([name, [type]]) => `${name}:${type}`);
  const optional = Object.entries(def.optional ?? {}).map(([name, [type]]) => `[${name}:${type}]`);
  return [def.name, ...required, ...optional].join(' ');
}

const defOf = (action: unknown): ActionDef | undefined => ACTION_DEFS.find((d) => d.name === action);

/** The long text of one action, or of all when `action` names none. */
export function help(action?: unknown): string {
  const one = defOf(action);
  if (!one) return ACTION_DEFS.map((d) => help(d.name)).join('\n\n');
  const args = Object.entries({ ...one.required, ...one.optional }).flatMap(([name, [, description]]) => (description ? [`  ${name}: ${description}`] : []));
  return [usage(one), `  ${one.description}`, ...args].join('\n');
}

export const DESCRIPTION = [
  'Drive the app\'s built-in browser, which the user sees. Take a snapshot to get element refs (e12) before click, hover, type, fill_form, select; take a new one after the page changes. Actions and their args (required, [optional]):',
  ...ACTION_DEFS.map(usage),
  `${HELP_USAGE} explains one action or all in detail.`,
].join('\n');

/**
 * Models often put an action's arguments next to `action` instead of inside `args`, which the
 * schema would refuse as unknown fields: they are moved into `args` (a key given in both keeps
 * the value of `args`).
 */
export function foldArguments(raw: unknown): unknown {
  if (!isRecord(raw) || typeof raw['action'] !== 'string') return raw;
  const { action, args, ...stray } = raw;
  if (!Object.keys(stray).length || (args !== undefined && args !== null && !isRecord(args))) return raw;
  return { action, args: { ...stray, ...(isRecord(args) ? args : {}) } };
}

const pending = new Map<string, (reply: BrowserReply) => void>();

function request(ctx: ExtensionContext, action: BrowserAction, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<BrowserReply> {
  const id = randomBytes(9).toString('base64url');
  const images = ctx.model?.input?.includes('image') === true;
  return new Promise<BrowserReply>((resolve, reject) => {
    const timer = setTimeout(() => done(() => reject(new Error(`the browser did not answer in ${REQUEST_TIMEOUT_MS / 1000} s`))), REQUEST_TIMEOUT_MS);
    const onAbort = () => done(() => reject(new Error('aborted')));
    const done = (finish: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      pending.delete(id);
      finish();
    };
    if (signal?.aborted) return reject(new Error('aborted'));
    signal?.addEventListener('abort', onAbort, { once: true });
    pending.set(id, (reply) => done(() => resolve(reply)));
    ctx.ui.notify(eventMessage(BROWSER_CHANNEL, { id, action, args, images }), 'info');
  });
}

async function toResult(reply: BrowserReply, def: ActionDef): Promise<AgentToolResult<undefined>> {
  if (!reply.ok) throw new Error(`${reply.message}\nUsage: ${usage(def)}`);
  const text = reply.page ? `${reply.text}\n${wrapUntrusted(reply.page)}` : reply.text;
  const content: AgentToolResult<undefined>['content'] = [{ type: 'text', text }];
  if (reply.image) {
    try {
      content.push({ type: 'image', mimeType: reply.image.mimeType, data: (await readFile(reply.image.file)).toString('base64') });
    } finally {
      await rm(reply.image.file, { force: true });
    }
  }
  return { content, details: undefined };
}

export function createBrowser(enabled: boolean) {
  return function browser(pi: ExtensionAPI): void {
    if (!enabled) return;

    pi.registerCommand(BROWSER_REPLY_COMMAND, {
      description: 'nullcode internal: reply of the built-in browser',
      handler: async (args, ctx) => {
        const [nonce = '', id = '', encoded = ''] = args.trim().split(/\s+/);
        if (!NONCE.test(nonce)) return;
        let reply: unknown;
        try {
          reply = decodeArg(encoded);
        } catch {
          reply = undefined;
        }
        // A reply to a call that was aborted or timed out finds no waiter; its picture is dropped.
        if (isBrowserReply(reply)) {
          const waiter = pending.get(id);
          if (waiter) waiter(reply);
          else if (reply.ok && reply.image) await rm(reply.image.file, { force: true });
        }
        ctx.ui.notify(replyMessage(nonce, { ok: isBrowserReply(reply) }), 'info');
      },
    });

    pi.registerTool({
      name: 'browser',
      label: 'Browser',
      description: DESCRIPTION,
      promptSnippet: 'Drive the built-in browser: open pages, read, click, type, debug',
      parameters: {
        type: 'object',
        additionalProperties: false,
        required: ['action'],
        properties: { action: { type: 'string', enum: ['help', ...BROWSER_ACTIONS] }, args: { type: 'object', description: 'Arguments of the action.' } },
      } as never,
      prepareArguments: foldArguments as never,
      // pi runs a message's tool calls in parallel by default; these share one page and one tab.
      executionMode: 'sequential',
      async execute(_id, raw, signal, _onUpdate, ctx) {
        const call: Record<string, unknown> = isRecord(raw) ? raw : {};
        const args = isRecord(call['args']) ? call['args'] : {};
        if (call['action'] === 'help') return { content: [{ type: 'text', text: help(args['action']) }], details: undefined };
        const def = defOf(call['action']);
        if (!def) throw new Error(`unknown action ${String(call['action'])}; use one of ${BROWSER_ACTIONS.join(', ')}`);
        return toResult(await request(ctx, def.name, args, signal), def);
      },
    });
  };
}

export default createBrowser(process.env[BROWSER_ENV] === '1');
