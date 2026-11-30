/**
 * nullcode browser: a pi extension with the `browser_*` tools, which drive the app's built-in
 * browser (src/shared/browser.ts). The pages live in the main process; this extension only carries
 * calls there and replies back.
 *
 * - Registers nothing unless the app set `NULLCODE_BROWSER=1` (Agent setting `browserTools`).
 *   Project sessions only: chats have an allowlist of tools, and subagents do not load it.
 * - A call is a `browser` event (`ctx.ui.notify`); the reply comes as the command
 *   `/nc-browser-reply <nonce> <id> <encoded reply>`. A screenshot travels as a file the main
 *   process wrote, read and deleted here.
 * - Text taken from the page is untrusted: it is wrapped in a tag with a random nonce.
 */
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { randomBytes } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import { BROWSER_CHANNEL, BROWSER_ENV, BROWSER_REPLY_COMMAND, COLOR_SCHEMES, CPU_RATES, DEVICES, MAX_VIEWPORT, MIN_VIEWPORT, NETWORKS, isBrowserReply, type BrowserReply, type BrowserTool } from '../src/shared/browser.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../src/shared/extension-rpc.ts';
import { isRecord } from '../src/shared/guards.ts';
import { wrapUntrusted } from '../src/shared/web.ts';

/** A call waits this long for the main process (wait and navigation have their own shorter limits there). */
const REQUEST_TIMEOUT_MS = 120_000;

const snapshotFlag = { type: 'boolean', description: 'Also return a new snapshot.' };
const ref = { type: 'string', minLength: 1, maxLength: 32, description: 'Ref from browser_snapshot.' };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', additionalProperties: false, required, properties });

/**
 * Tool definitions: name, description, parameters. The workflow (refs, snapshots) is explained once,
 * in browser_snapshot; the other descriptions say only what is particular to their tool.
 */
export const TOOL_DEFS: ReadonlyArray<{ name: BrowserTool; label: string; description: string; snippet: string; parameters: unknown }> = [
  {
    name: 'browser_tabs',
    label: 'Browser tabs',
    description: 'Tabs of the built-in browser, which the user sees in the app. The other tools act on your tab, marked "agent"; a tab you open or select becomes yours. The list also shows the tabs the user opened; select one when the user asks you to work in it.',
    snippet: 'Manage browser tabs',
    parameters: obj({ action: { type: 'string', enum: ['list', 'new', 'select', 'close'] }, url: { type: 'string', maxLength: 4096, description: 'For new.' }, tab: { type: 'string', maxLength: 32, description: 'Tab id, for select and close.' } }, ['action']),
  },
  {
    name: 'browser_navigate',
    label: 'Browser navigate',
    description: 'Open an http(s) URL (local dev servers too) in your tab of the built-in browser, or go back, forward, reload. Opens a new tab if you have none, never one the user opened (browser_tabs select takes those). Waits for the load (at most 30 s); returns the final URL, HTTP status and title.',
    snippet: 'Open a web page in the built-in browser',
    parameters: obj({ url: { type: 'string', minLength: 1, maxLength: 4096, description: 'URL, or back, forward, reload.' } }, ['url']),
  },
  {
    name: 'browser_snapshot',
    label: 'Browser snapshot',
    description: 'The page as an accessibility tree in text: role, name, states, value and a ref (e12) per element. Take one before acting: the element tools need its refs, which work while their element exists. Prefer it to a screenshot for finding and reading things. After the page changes, take a new one, or pass snapshot: true to the action. Iframe content is left out.',
    snippet: 'Read the page with element refs',
    parameters: obj({}),
  },
  {
    name: 'browser_click',
    label: 'Browser click',
    description: 'Scroll an element into view and click its center with a real mouse event (a tap when emulating a phone or tablet). If another element covers that point, it gets the click; the reply says so.',
    snippet: 'Click an element',
    parameters: obj({ ref, double: { type: 'boolean', description: 'Double-click.' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, snapshot: snapshotFlag }, ['ref']),
  },
  {
    name: 'browser_hover',
    label: 'Browser hover',
    description: 'Move the mouse over an element (menus, tooltips).',
    snippet: 'Hover an element',
    parameters: obj({ ref, snapshot: snapshotFlag }, ['ref']),
  },
  {
    name: 'browser_type',
    label: 'Browser type',
    description: 'Focus an editable element and insert text (input events, no key events; for keys use browser_press).',
    snippet: 'Type into a field',
    parameters: obj({ ref, text: { type: 'string', maxLength: 100_000 }, clear: { type: 'boolean', description: 'Replace the content.' }, submit: { type: 'boolean', description: 'Press Enter after.' }, snapshot: snapshotFlag }, ['ref', 'text']),
  },
  {
    name: 'browser_fill_form',
    label: 'Browser fill form',
    description: 'Fill several fields: text fields get value in place of their content, selects the option with that value or label, checkboxes "true" or "false", radios only "true" (set another option to change it).',
    snippet: 'Fill form fields',
    parameters: obj({ fields: { type: 'array', minItems: 1, maxItems: 50, items: obj({ ref, value: { type: 'string', maxLength: 100_000 } }, ['ref', 'value']) }, snapshot: snapshotFlag }, ['fields']),
  },
  {
    name: 'browser_select',
    label: 'Browser select',
    description: 'Select options of a <select> by value or label; several only in a multiple select.',
    snippet: 'Select options',
    parameters: obj({ ref, values: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', maxLength: 1000 } }, snapshot: snapshotFlag }, ['ref', 'values']),
  },
  {
    name: 'browser_press',
    label: 'Browser press key',
    description: 'Press a key or combination in the focused element: Enter, Escape, Tab, ArrowDown, F5, a, Shift+Tab, Control+A, Meta+ArrowLeft.',
    snippet: 'Press a key',
    parameters: obj({ key: { type: 'string', minLength: 1, maxLength: 40 }, snapshot: snapshotFlag }, ['key']),
  },
  {
    name: 'browser_dialog',
    label: 'Browser dialog',
    description: 'Answer the alert, confirm or prompt the page opened; until then, calls on the page fail.',
    snippet: 'Answer a page dialog',
    parameters: obj({ accept: { type: 'boolean' }, text: { type: 'string', maxLength: 10_000, description: 'For a prompt; default: its default text.' } }, ['accept']),
  },
  {
    name: 'browser_wait',
    label: 'Browser wait',
    description: 'Wait until the page shows text and/or a ref or text is gone.',
    snippet: 'Wait for the page',
    parameters: obj({ text: { type: 'string', maxLength: 1000, description: 'Must appear.' }, gone: { type: 'string', maxLength: 1000, description: 'Ref or text that must go.' }, timeout: { type: 'number', minimum: 0.1, maximum: 30, description: 'Seconds; default 10.' } }),
  },
  {
    name: 'browser_screenshot',
    label: 'Browser screenshot',
    description: 'A picture of the viewport, the whole page (fullPage, top 10000 px) or one element, for layout and visual checks; not for finding things.',
    snippet: 'See how the page looks',
    parameters: obj({ ref: { ...ref, description: 'Only this element.' }, fullPage: { type: 'boolean' } }),
  },
  {
    name: 'browser_console',
    label: 'Browser console',
    description: 'Console messages and uncaught errors of your tab since the last call (all: every kept one, across loads).',
    snippet: 'Read console messages and errors',
    parameters: obj({ all: { type: 'boolean' }, level: { type: 'string', enum: ['all', 'error', 'warning'], description: 'warning includes errors. Default all.' } }),
  },
  {
    name: 'browser_network',
    label: 'Browser network',
    description: 'Requests of your tab since the page loaded: id, method, URL, status, type. Static files (images, fonts, styles, scripts) only with all. With id: headers and response body of one request.',
    snippet: 'List network requests',
    parameters: obj({ filter: { type: 'string', maxLength: 500, description: 'Substring of the URL.' }, failed: { type: 'boolean', description: 'Only failures and statuses >= 400.' }, all: { type: 'boolean' }, id: { type: 'string', maxLength: 64 } }),
  },
  {
    name: 'browser_evaluate',
    label: 'Browser evaluate',
    description: 'Run a JavaScript expression in the page; returns its value as JSON, a promise awaited. No top-level await: wrap code in (async () => {...})(). For what other tools do not cover: app state, storage, computed styles.',
    snippet: 'Run JavaScript in the page',
    parameters: obj({ expression: { type: 'string', minLength: 1, maxLength: 100_000 } }, ['expression']),
  },
  {
    name: 'browser_emulate',
    label: 'Browser emulate',
    description: 'Emulate a device or viewport, color scheme, network and CPU for your tab; omitted fields stay. Phones and tablets get touch input.',
    snippet: 'Emulate devices, dark mode, slow network',
    parameters: obj({
      device: { type: 'string', maxLength: 40, description: `responsive (fills the panel), custom (width, height), ${DEVICES.map((d) => d.id).join(', ')}.` },
      width: { type: 'integer', minimum: MIN_VIEWPORT, maximum: MAX_VIEWPORT },
      height: { type: 'integer', minimum: MIN_VIEWPORT, maximum: MAX_VIEWPORT },
      landscape: { type: 'boolean' },
      colorScheme: { type: 'string', enum: [...COLOR_SCHEMES] },
      network: { type: 'string', enum: [...NETWORKS] },
      cpu: { type: 'integer', enum: [...CPU_RATES], description: 'Slowdown factor.' },
    }),
  },
  {
    name: 'browser_mock',
    label: 'Browser mock',
    description: 'Replace responses to your tab\'s requests to test error, empty and slow states. add: matching requests get status, body and headers, or fail with abort, after delayMs; delayMs alone delays the real response; same pattern replaces. remove: pattern, or all. The user sees active mocks.',
    snippet: 'Mock network responses',
    parameters: obj({
      action: { type: 'string', enum: ['add', 'remove', 'list'] },
      pattern: { type: 'string', maxLength: 2000, description: 'Whole URL, * and ? wildcards: "*/api/orders*".' },
      status: { type: 'integer', minimum: 100, maximum: 599, description: 'Default 200 with body.' },
      body: { type: 'string', maxLength: 1_000_000 },
      contentType: { type: 'string', maxLength: 200, description: 'Default: JSON if body starts with { or [, else text.' },
      headers: { type: 'object', additionalProperties: { type: 'string' } },
      delayMs: { type: 'integer', minimum: 0, maximum: 60_000 },
      abort: { type: 'boolean' },
    }, ['action']),
  },
  {
    name: 'browser_cookies',
    label: 'Browser cookies',
    description: 'Cookies of the built-in browser, httpOnly too: list (all, or by url or domain), set, delete (by name), clear (all). url defaults to your tab\'s page for set and delete. Shared by all sessions, in memory until the app quits.',
    snippet: 'Read and set cookies',
    parameters: obj({
      action: { type: 'string', enum: ['list', 'set', 'delete', 'clear'] },
      url: { type: 'string', maxLength: 4096 },
      domain: { type: 'string', maxLength: 255 },
      name: { type: 'string', maxLength: 4096 },
      value: { type: 'string', maxLength: 4096 },
      path: { type: 'string', maxLength: 1024 },
      httpOnly: { type: 'boolean' },
      secure: { type: 'boolean' },
      sameSite: { type: 'string', enum: ['lax', 'strict', 'no_restriction'] },
      expires: { type: 'number', description: 'Unix time in seconds; omitted: a session cookie.' },
    }, ['action']),
  },
];

/** Requests waiting for their reply, by id. */
const pending = new Map<string, (reply: BrowserReply) => void>();

/** Sends a request and waits for the reply. */
function request(ctx: ExtensionContext, tool: BrowserTool, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<BrowserReply> {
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
    ctx.ui.notify(eventMessage(BROWSER_CHANNEL, { id, tool, args, images }), 'info');
  });
}

/** The tool result of a reply. */
async function toResult(reply: BrowserReply): Promise<AgentToolResult<undefined>> {
  if (!reply.ok) throw new Error(reply.message);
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

/**
 * The extension.
 * @param enabled Whether to register the tools.
 */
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

    for (const def of TOOL_DEFS) {
      pi.registerTool({
        name: def.name,
        label: def.label,
        description: def.description,
        promptSnippet: def.snippet,
        parameters: def.parameters as never,
        // pi runs a message's tool calls in parallel by default; these share one page and one tab.
        executionMode: 'sequential',
        async execute(_id, raw, signal, _onUpdate, ctx) {
          const args = isRecord(raw) ? raw : {};
          return toResult(await request(ctx, def.name, args, signal));
        },
      });
    }
  };
}

/** Extension entry point. */
export default createBrowser(process.env[BROWSER_ENV] === '1');
