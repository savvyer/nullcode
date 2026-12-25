/**
 * The `browser` tool, which drives the app's built-in browser (src/shared/browser.ts). The pages
 * live in the main process; this extension only carries calls there and replies back.
 *
 * - Registers nothing unless the app set `NULLCODE_BROWSER=1` (Agent setting `browserTools`).
 *   Subagents do not load it.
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
import { BROWSER_ACTIONS, BROWSER_CHANNEL, BROWSER_ENV, BROWSER_REPLY_COMMAND, isBrowserReply, type BrowserAction, type BrowserReply } from '../../src/shared/browser.ts';
import { ACTION_DEFS, actionDef, help, usage, type ActionDef } from '../../src/shared/browser-actions.ts';
import { decodeArg, eventMessage, NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { wrapUntrusted } from '../../src/shared/web.ts';
import { NAMESPACES } from '../../src/shared/tool-namespaces.ts';

/** A call waits this long for the main process (wait and navigation have their own shorter limits there). */
const REQUEST_TIMEOUT_MS = 120_000;

export const DESCRIPTION = [
  'Drive the app\'s built-in browser, which the user sees. Take a snapshot to get element refs (e12) before click, hover, type, fill_form, select; take a new one after the page changes. Actions and their args (required, [optional]):',
  ...ACTION_DEFS.map(usage),
  'help [action:string] explains one action or all in detail.',
].join('\n');

/**
 * Models often put an action's arguments next to `action` instead of inside `args`, which the
 * schema would refuse as unknown fields: they are moved into `args` (a key given in both keeps
 * the value of `args`). `args` written as a JSON string is read as that object.
 */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function foldArguments(raw: unknown): unknown {
  if (!isRecord(raw) || typeof raw['action'] !== 'string') return raw;
  const { action, args: given, ...stray } = raw;
  const args = typeof given === 'string' ? parseJson(given) : given;
  if ((!Object.keys(stray).length && args === given) || (args !== undefined && args !== null && !isRecord(args))) return raw;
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

/**
 * What a script gets for a screenshot when the model takes no images: a transparent pixel, because
 * `image()` throws on a string and the script's other results would be lost with it. pi tells the
 * model of the omitted image, and `note` says why.
 */
const NO_PICTURE = { type: 'image' as const, mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==' };

async function toResult(reply: BrowserReply, def: ActionDef): Promise<AgentToolResult<undefined>> {
  if (!reply.ok) throw new Error(`${reply.message}\nUsage: ${usage(def)}`);
  const text = reply.page ? `${reply.text}\n${wrapUntrusted(reply.page)}` : reply.text;
  if (!reply.image) return def.name === 'screenshot' ? { ...textResult(text), structuredContent: { ...NO_PICTURE, note: text } } : textResult(text);
  let data: string;
  try {
    data = (await readFile(reply.image.file)).toString('base64');
  } finally {
    await rm(reply.image.file, { force: true });
  }
  const image = { type: 'image' as const, mimeType: reply.image.mimeType, data };
  return { content: [{ type: 'text', text }, image], details: undefined, structuredContent: { ...image, note: text } };
}

function textResult(text: string): AgentToolResult<undefined> {
  return { content: [{ type: 'text', text }], details: undefined, structuredContent: text };
}

/**
 * As pi's `read` (pi 1.10.0): a script gets the text, or for a screenshot an image block it shows
 * with `image()`. Without it a script would get the text alone and the picture would be lost.
 */
const OUTPUT_SCHEMA = {
  anyOf: [
    { type: 'string' },
    {
      type: 'object',
      required: ['type', 'data', 'mimeType', 'note'],
      properties: { type: { const: 'image' }, data: { type: 'string' }, mimeType: { type: 'string' }, note: { type: 'string', description: 'The text of the reply.' } },
    },
  ],
};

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
      exposure: 'deferred',
      namespace: NAMESPACES.browser,
      outputSchema: OUTPUT_SCHEMA as never,
      // Read with the tool's API, as it is called only from scripts. Without the first two, setTimeout and
      // file URLs were the first calls to fail in most real sessions; without the last, qwen4 returned the
      // block and so read its base64 as text before it found `image()` (December 2026).
      promptGuidelines: [
        'Codemode scripts have no setTimeout: to pause, use the wait action with timeout alone, in seconds: await tools.browser({ action: "wait", args: { timeout: 2 } }).',
        'Only http(s) pages open, never file://. For a local HTML file start a static server with a background bash command and open it at http://localhost:<port>/.',
        'In a codemode script a screenshot resolves to an image block r: show it with image(r), the whole block, not r.data, and return r.note; never return r itself, which prints its base64.',
      ],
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
        if (call['action'] === 'help') {
          const topic = args['action'] ?? undefined;
          // Every action's text is long: a misspelt name is refused, not answered with all of them.
          if (topic !== undefined && !actionDef(topic)) throw new Error(`unknown action ${String(topic)}; use one of ${BROWSER_ACTIONS.join(', ')}\nUsage: help [action:string]`);
          return textResult(help(topic));
        }
        const def = actionDef(call['action']);
        if (!def) throw new Error(`unknown action ${String(call['action'])}; use one of ${BROWSER_ACTIONS.join(', ')}`);
        return toResult(await request(ctx, def.name, args, signal), def);
      },
    });
  };
}

export default createBrowser(process.env[BROWSER_ENV] === '1');
