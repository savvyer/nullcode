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
import { BROWSER_CHANNEL, BROWSER_ENV, BROWSER_REPLY_COMMAND, isBrowserReply, type BrowserReply, type BrowserTool } from '../src/shared/browser.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../src/shared/extension-rpc.ts';
import { wrapUntrusted } from '../src/shared/web.ts';

/** A call waits this long for the main process (wait and navigation have their own shorter limits there). */
const REQUEST_TIMEOUT_MS = 120_000;

const snapshotFlag = { type: 'boolean', description: 'Also return a fresh snapshot after the action (default false).' };
const ref = { type: 'string', minLength: 1, maxLength: 32, description: 'Element ref from the latest browser_snapshot, like "e12".' };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', additionalProperties: false, required, properties });

/** Tool definitions: name, description, parameters. */
export const TOOL_DEFS: ReadonlyArray<{ name: BrowserTool; label: string; description: string; snippet: string; parameters: unknown }> = [
  {
    name: 'browser_tabs',
    label: 'Browser tabs',
    description: 'List, open, select or close tabs of the built-in browser, which the user sees in the app. You work on one tab, marked "agent"; new and selected tabs become yours.',
    snippet: 'Manage tabs of the built-in browser',
    parameters: obj({ action: { type: 'string', enum: ['list', 'new', 'select', 'close'] }, url: { type: 'string', maxLength: 4096, description: 'For new.' }, tab: { type: 'string', maxLength: 32, description: 'Tab id, for select and close.' } }, ['action']),
  },
  {
    name: 'browser_navigate',
    label: 'Browser navigate',
    description: 'Open a URL in your tab of the built-in browser (http or https, local dev servers included), or "back", "forward", "reload". Opens a tab if you have none. Returns the final URL, HTTP status and title. Use browser_snapshot to see the page.',
    snippet: 'Open a web page in the built-in browser to check a web app',
    parameters: obj({ url: { type: 'string', minLength: 1, maxLength: 4096, description: 'URL, or back, forward, reload.' } }, ['url']),
  },
  {
    name: 'browser_snapshot',
    label: 'Browser snapshot',
    description: 'The page as an accessibility tree in text: roles, names, values, states, each element with a ref for the other tools. Cheaper and more reliable than a screenshot; take a new one after the page changed. Iframes are not included.',
    snippet: 'Read the page structure with element refs',
    parameters: obj({}),
  },
  {
    name: 'browser_click',
    label: 'Browser click',
    description: 'Scroll an element into view and click its center with a real mouse event (a tap in mobile emulation). Reports when another element covers that point.',
    snippet: 'Click an element',
    parameters: obj({ ref, double: { type: 'boolean' }, button: { type: 'string', enum: ['left', 'right', 'middle'] }, snapshot: snapshotFlag }, ['ref']),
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
    description: 'Focus an editable element and type text as keyboard input. clear replaces what it holds; submit presses Enter after.',
    snippet: 'Type into a field',
    parameters: obj({ ref, text: { type: 'string', maxLength: 100_000 }, clear: { type: 'boolean' }, submit: { type: 'boolean' }, snapshot: snapshotFlag }, ['ref', 'text']),
  },
  {
    name: 'browser_fill_form',
    label: 'Browser fill form',
    description: 'Fill several fields in one call: text fields get the value typed (replacing their content), selects pick the option with that value or label, checkboxes and radios take "true" or "false".',
    snippet: 'Fill form fields',
    parameters: obj({ fields: { type: 'array', minItems: 1, maxItems: 50, items: obj({ ref, value: { type: 'string', maxLength: 100_000 } }, ['ref', 'value']) }, snapshot: snapshotFlag }, ['fields']),
  },
  {
    name: 'browser_select',
    label: 'Browser select',
    description: 'Select options of a <select> by value or label (several for a multiple select).',
    snippet: 'Select options',
    parameters: obj({ ref, values: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string', maxLength: 1000 } }, snapshot: snapshotFlag }, ['ref', 'values']),
  },
  {
    name: 'browser_press',
    label: 'Browser press key',
    description: 'Press a key or combination in the focused element: Enter, Escape, Tab, ArrowDown, a, Shift+Tab, Control+A.',
    snippet: 'Press a key',
    parameters: obj({ key: { type: 'string', minLength: 1, maxLength: 40 }, snapshot: snapshotFlag }, ['key']),
  },
  {
    name: 'browser_dialog',
    label: 'Browser dialog',
    description: 'Answer the alert, confirm or prompt dialog the page opened; other calls fail while one is open.',
    snippet: 'Answer a page dialog',
    parameters: obj({ accept: { type: 'boolean' }, text: { type: 'string', maxLength: 10_000, description: 'Answer of a prompt.' } }, ['accept']),
  },
  {
    name: 'browser_wait',
    label: 'Browser wait',
    description: 'Wait until text appears on the page, or an element (ref) or text is gone; at most timeout seconds (default 10, max 30).',
    snippet: 'Wait for the page',
    parameters: obj({ text: { type: 'string', maxLength: 1000 }, gone: { type: 'string', maxLength: 1000, description: 'A ref or a text that must disappear.' }, timeout: { type: 'number', minimum: 0.1, maximum: 30 } }),
  },
  {
    name: 'browser_screenshot',
    label: 'Browser screenshot',
    description: 'A picture of the viewport, of the whole page (fullPage) or of one element (ref), for layout and visual checks. Use browser_snapshot to find things to act on.',
    snippet: 'See how the page looks',
    parameters: obj({ ref: { ...ref, description: 'Only this element.' }, fullPage: { type: 'boolean' } }),
  },
  {
    name: 'browser_console',
    label: 'Browser console',
    description: 'Console messages and uncaught errors of your tab since the last call (all: since the page loaded).',
    snippet: 'Read console messages and errors',
    parameters: obj({ all: { type: 'boolean' }, level: { type: 'string', enum: ['all', 'error', 'warning'], description: 'Default all.' } }),
  },
  {
    name: 'browser_network',
    label: 'Browser network',
    description: 'Requests of your tab since the page loaded: method, URL, status, type. Static files (images, fonts, styles, scripts) only with all. With id: headers and the response body of one request.',
    snippet: 'List network requests',
    parameters: obj({ filter: { type: 'string', maxLength: 500, description: 'Substring of the URL.' }, failed: { type: 'boolean', description: 'Only failures and statuses >= 400.' }, all: { type: 'boolean' }, id: { type: 'string', maxLength: 64 } }),
  },
  {
    name: 'browser_evaluate',
    label: 'Browser evaluate',
    description: 'Run a JavaScript expression in the page and return its value as JSON (a promise is awaited; for await, wrap code in an async arrow called at once). For what the other tools do not cover: app state, storage, computed styles.',
    snippet: 'Run JavaScript in the page',
    parameters: obj({ expression: { type: 'string', minLength: 1, maxLength: 100_000 } }, ['expression']),
  },
  {
    name: 'browser_emulate',
    label: 'Browser emulate',
    description: 'Emulate a device or viewport, color scheme, network and CPU for your tab; omitted fields stay. device: "responsive" (fills the panel), "custom" with width and height, or one of: iphone-se, iphone-15, iphone-15-pro-max, pixel-8, galaxy-s24, ipad-mini, ipad-air, ipad-pro, laptop, laptop-l, desktop.',
    snippet: 'Emulate devices, dark mode, slow network',
    parameters: obj({
      device: { type: 'string', maxLength: 40 },
      width: { type: 'integer', minimum: 200, maximum: 4000 },
      height: { type: 'integer', minimum: 200, maximum: 4000 },
      landscape: { type: 'boolean' },
      colorScheme: { type: 'string', enum: ['system', 'light', 'dark'] },
      network: { type: 'string', enum: ['online', 'fast4g', 'slow3g', 'offline'] },
      cpu: { type: 'integer', enum: [1, 4, 6], description: 'Slowdown factor.' },
    }),
  },
  {
    name: 'browser_mock',
    label: 'Browser mock',
    description: 'Replace responses of your tab\'s requests to test error, empty and slow states without touching the backend. add: requests whose URL matches pattern (* and ? wildcards, whole URL, e.g. "*/api/orders*") get status, body and headers, after delayMs; or fail with abort; delayMs alone delays the real response. remove: one pattern or all. list. The user sees active mocks.',
    snippet: 'Mock network responses',
    parameters: obj({
      action: { type: 'string', enum: ['add', 'remove', 'list'] },
      pattern: { type: 'string', maxLength: 2000 },
      status: { type: 'integer', minimum: 100, maximum: 599 },
      body: { type: 'string', maxLength: 1_000_000 },
      contentType: { type: 'string', maxLength: 200 },
      headers: { type: 'object', additionalProperties: { type: 'string' } },
      delayMs: { type: 'integer', minimum: 0, maximum: 60_000 },
      abort: { type: 'boolean' },
    }, ['action']),
  },
  {
    name: 'browser_cookies',
    label: 'Browser cookies',
    description: 'Cookies of the built-in browser, httpOnly ones too: list (by url or domain), set, delete (name and url), clear (all). The browser profile is shared by all sessions and lives in memory until the app quits.',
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
        // A reply to a call that was aborted or timed out finds no waiter; that is fine.
        if (isBrowserReply(reply)) pending.get(id)?.(reply);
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
        async execute(_id, raw, signal, _onUpdate, ctx) {
          const args = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
          return toResult(await request(ctx, def.name, args, signal));
        },
      });
    }
  };
}

/** Extension entry point. */
export default createBrowser(process.env[BROWSER_ENV] === '1');
