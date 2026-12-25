/**
 * The tools `web_search` and `web_fetch`, both answered by Exa's public MCP server
 * (`web_search_exa`, `web_fetch_exa`; no key, Exa's free rate limit).
 *
 * - Registers nothing unless the app set `NULLCODE_WEB=1` (Agent setting `webTools`), so
 *   subagents, which always load it, follow the setting too.
 * - The only host contacted is `EXA_ENDPOINT`: no redirects, no cookies, no key, no local
 *   fetching, so no request ever reaches the user's machine or network. Exa fetches pages from its
 *   own servers; URLs of local or private hosts are refused before they leave (they would only
 *   tell Exa about the user's network). No text names another tool: a subagent may have only these two.
 * - Everything Exa returns is untrusted: it is capped (`MAX_BODY_BYTES`, `MAX_OUTPUT_CHARS`) and
 *   wrapped in a tag with a random nonce, so a page cannot close the wrapper and pass as the
 *   tool's own words.
 * - Exa answers JSON-RPC over Streamable HTTP without `initialize`: one POST of `tools/call`,
 *   answered with one SSE `data:` line or a JSON body. Tool failures (bad key) come as HTTP 200 with
 *   `result.isError`.
 * - Without a key Exa limits `tools/call` per IP address, per second and per day, for both tools
 *   together (api/mcp.ts of exa-labs/exa-mcp-server). It does not publish the hosted values: on
 *   2026-12-17 a burst passed about 3 a second, and one call every 400 ms was never refused. HTTP 429
 *   does not name the limit, but its `Retry-After` does: a second or so, or the hours until the
 *   daily one resets. Calls start `CALL_GAP_MS` apart, and a refused one waits and repeats within
 *   `MAX_WAIT_MS`; other pi processes share the address, so pacing alone is not enough.
 */
import type { AgentToolResult, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { isIP } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isRecord } from '../../src/shared/guards.ts';
import { WEB_ENV, wrapUntrusted } from '../../src/shared/web.ts';
import { NAMESPACES } from '../../src/shared/tool-namespaces.ts';

export const EXA_ENDPOINT = 'https://mcp.exa.ai/mcp';
const TIMEOUT_MS = 30_000;
const CALL_GAP_MS = 400;
/** Longest a call waits for the rate limit, its turn included, before it fails. */
const MAX_WAIT_MS = 60_000;
/** First wait after a refusal that names no time; doubles with each further one. */
const BACKOFF_MS = 1000;
export const MAX_BODY_BYTES = 2_000_000;
/** Largest text handed to the model per call. */
export const MAX_OUTPUT_CHARS = 100_000;
const MAX_QUERY = 500;
const MAX_RESULTS = 10;
const DEFAULT_RESULTS = 5;
const MAX_URLS = 5;
const MAX_URL = 2048;
const DEFAULT_PAGE_CHARS = 10_000;
const MAX_PAGE_CHARS = 30_000;

const SEARCH_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['query'],
  properties: {
    query: { type: 'string', minLength: 1, maxLength: MAX_QUERY, description: 'A description of the ideal page, not keywords: "blog post comparing React and Vue performance", not "React vs Vue".' },
    numResults: { type: 'integer', minimum: 1, maximum: MAX_RESULTS, description: `Default ${DEFAULT_RESULTS}.` },
  },
};

const FETCH_PARAMS = {
  type: 'object',
  additionalProperties: false,
  required: ['urls'],
  properties: {
    urls: { type: 'array', minItems: 1, maxItems: MAX_URLS, items: { type: 'string', minLength: 1, maxLength: MAX_URL }, description: 'Public URLs; put all pages you need in one call.' },
    maxCharacters: { type: 'integer', minimum: 1, maximum: MAX_PAGE_CHARS, description: `Per page; default ${DEFAULT_PAGE_CHARS}.` },
  },
};

/** The year is computed at load: pi's system prompt carries no date, and models assume their training year. */
const searchText = (): string =>
  `Search the web. Each result has title, URL, date and excerpts, often enough to answer; use web_fetch only for full text. The current year is ${new Date().getFullYear()}: put it in queries about recent things.`;
const FETCH_TEXT = 'Read web pages in full as Markdown. A remote service fetches them, so local, private-network and login-only pages are out of reach.';

/** Whether a host is this machine or a private network: a name without a dot, a local suffix, or a non-public IP literal. */
export function isLocalHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  const ip = isIP(host);
  if (ip === 4) return isLocalIPv4(host);
  if (ip === 6) return isLocalIPv6(host);
  return !host.includes('.') || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
}

function isLocalIPv4(host: string): boolean {
  const [a = 0, b = 0] = host.split('.').map(Number);
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0)) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
}

function isLocalIPv6(host: string): boolean {
  // fc00::/7 unique local, fe80::/10 link-local, ff00::/8 multicast; IPv4 embedded in `::` (compatible,
  // mapped: URL writes them in hex), NAT64 `64:ff9b::` and 6to4 `2002::` may carry a private address.
  return host.startsWith('::') || /^(f[cd]|fe[89ab]|ff|64:ff9b:|2002:)/.test(host);
}

export function checkUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error(`not a URL: ${raw.slice(0, 200)}`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`only http and https URLs: ${url.protocol}`);
  if (url.username || url.password) throw new Error('URLs with a user name or password are refused');
  if (isLocalHost(url.hostname)) throw new Error(`${url.hostname} is local or private; web_fetch cannot reach it`);
  return url.href;
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error(`Exa's answer is larger than ${MAX_BODY_BYTES} bytes; ask for fewer pages or characters`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseRpcBody(body: string, contentType: string): unknown {
  let json = body;
  if (contentType.includes('text/event-stream')) {
    // An event's data lines join with newlines; the answer is the last event that has data.
    const events = body.split(/\r?\n\r?\n/).map((event) => event.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n'));
    json = events.filter(Boolean).at(-1) ?? '';
  }
  try {
    return JSON.parse(json);
  } catch {
    throw new Error('Exa sent an answer that is not JSON-RPC');
  }
}

const PACE = Symbol.for('nullcode.web.pace');

/**
 * When the next call may start (`performance.now()`). On `globalThis`: each subagent and each
 * runtime loads its own copy of this module, and all share the limit.
 */
export const pace: { nextAt: number } = ((globalThis as { [PACE]?: { nextAt: number } })[PACE] ??= { nextAt: 0 });

class RateLimited extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(retryAfterMs?: number) {
    super("Exa's rate limit");
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfter(res: Response): number | undefined {
  const seconds = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
  return seconds >= 0 ? seconds * 1000 : undefined;
}

function duration(ms: number): string {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 120) return `${seconds} s`;
  const minutes = Math.ceil(seconds / 60);
  return minutes < 120 ? `${minutes} min` : `${Math.ceil(minutes / 60)} h`;
}

const NOT_RUN = 'This call returned nothing. web_search and web_fetch share the limit.';

/** Runs `call` at its turn, and again after each rate limit refusal while the waits fit `maxWaitMs`. */
async function paced(maxWaitMs: number, signal: AbortSignal | undefined, call: () => Promise<string>): Promise<string> {
  const deadline = performance.now() + maxWaitMs;
  let refusals = 0;
  for (;;) {
    signal?.throwIfAborted();
    const now = performance.now();
    if (now < pace.nextAt) {
      if (pace.nextAt > deadline) {
        const why = refusals > 0 ? `Exa refused it ${refusals} times` : 'too many web calls are ahead of it or Exa is refusing calls';
        throw new Error(`Rate limited: this call could not run within ${duration(maxWaitMs)}; ${why} because of its free rate limit. ${NOT_RUN} Make fewer calls at once, and try again later or go on without it.`);
      }
      await sleep(pace.nextAt - now, undefined, { signal });
      continue;
    }
    pace.nextAt = now + CALL_GAP_MS;
    try {
      return await call();
    } catch (error) {
      if (!(error instanceof RateLimited)) throw error;
      const { retryAfterMs } = error;
      // Not kept in `pace`: the address may change (VPN, another network) long before that time.
      if (retryAfterMs !== undefined && retryAfterMs > maxWaitMs) {
        throw new Error(`Rate limited: Exa's free limit for this network address is used up, most likely the daily one; it resets in about ${duration(retryAfterMs)} (${new Date(Date.now() + retryAfterMs).toISOString()}). ${NOT_RUN} Do not repeat it before then: go on without web access, or tell the user.`);
      }
      // The random part keeps pi processes that were refused together from repeating together.
      const wait = (retryAfterMs ?? BACKOFF_MS * 2 ** refusals) + Math.random() * CALL_GAP_MS;
      refusals++;
      pace.nextAt = Math.max(pace.nextAt, performance.now() + wait);
    }
  }
}

/** The text of a `tools/call` result; throws for every kind of failure. */
function resultText(message: unknown): string {
  const m = isRecord(message) ? message : {};
  if (m['error'] !== undefined) throw new Error(`Exa: ${String(isRecord(m['error']) ? m['error']['message'] : m['error'])}`);
  const result = isRecord(m['result']) ? m['result'] : {};
  const content: unknown[] = Array.isArray(result['content']) ? result['content'] : [];
  const text = content.flatMap((c) => (isRecord(c) && c['type'] === 'text' && typeof c['text'] === 'string' ? [c['text']] : [])).join('\n\n');
  // The limit of the API behind the MCP server: HTTP 200, and no time to wait.
  if (isRecord(result['_meta']) && result['_meta']['ai.exa/rateLimited'] === true) throw new RateLimited();
  if (result['isError']) throw new Error(`Exa: ${text.slice(0, 500) || 'error'}`);
  if (!text) throw new Error('Exa returned nothing');
  return text;
}

/**
 * @param endpoint `EXA_ENDPOINT` (tests pass a local server).
 * @param timeoutMs Per request, on top of the turn's abort signal.
 */
async function callExa(endpoint: string, timeoutMs: number, tool: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<string> {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } }),
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (res.status === 429) {
      await res.body?.cancel();
      throw new RateLimited(parseRetryAfter(res));
    }
    if (!res.ok) throw new Error(`Exa answered HTTP ${res.status}`);
    return resultText(parseRpcBody(await readCapped(res), res.headers.get('content-type') ?? ''));
  } catch (error) {
    if (signal?.aborted) throw error;
    if (timeout.aborted) throw new Error(`Exa did not answer in ${timeoutMs / 1000} s`);
    if (error instanceof TypeError) throw new Error(`Exa cannot be reached: ${error.message}`);
    throw error;
  }
}

function result(text: string): AgentToolResult<undefined> {
  const capped = text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[truncated at ${MAX_OUTPUT_CHARS} characters]` : text;
  return { content: [{ type: 'text', text: wrapUntrusted(capped) }], details: undefined };
}

/** Models sometimes pass the query alone (seen with qwen4, December 2026). */
export const searchArguments = (raw: unknown): unknown => (typeof raw === 'string' ? { query: raw } : raw);

/** Models often write `url`, one page or a list, or pass the address alone (measured with qwen4, December 2026): both are read as `urls`. */
export function fetchArguments(raw: unknown): unknown {
  if (typeof raw === 'string') return { urls: [raw] };
  if (!isRecord(raw) || raw['urls'] !== undefined || raw['url'] === undefined) return raw;
  const { url, ...rest } = raw;
  return { ...rest, urls: Array.isArray(url) ? url : [url] };
}

// Arguments of calls from codemode scripts may not have passed pi's schema check.
const clamp = (value: unknown, fallback: number, max: number): number => Math.min(Math.max(Math.trunc(Number.isFinite(value) ? (value as number) : fallback), 1), max);

export function createWeb(options: { endpoint: string; enabled: boolean; timeoutMs?: number; maxWaitMs?: number }) {
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;
  const call = (tool: string, args: Record<string, unknown>, signal: AbortSignal | undefined): Promise<string> =>
    paced(options.maxWaitMs ?? MAX_WAIT_MS, signal, () => callExa(options.endpoint, timeoutMs, tool, args, signal));
  return function web(pi: ExtensionAPI): void {
    if (!options.enabled) return;

    pi.registerTool({
      name: 'web_search',
      label: 'Web search',
      description: searchText(),
      promptSnippet: 'Search the web for current information',
      exposure: 'deferred',
      namespace: NAMESPACES.web,
      parameters: SEARCH_PARAMS as never,
      prepareArguments: searchArguments as never,
      async execute(_id, raw, signal) {
        const { query, numResults } = raw as { query: unknown; numResults?: number };
        const q = String(query ?? '').slice(0, MAX_QUERY);
        const text = await call('web_search_exa', { query: q, objective: q, numResults: clamp(numResults, DEFAULT_RESULTS, MAX_RESULTS) }, signal);
        return result(text);
      },
    });

    pi.registerTool({
      name: 'web_fetch',
      label: 'Web fetch',
      description: FETCH_TEXT,
      promptSnippet: 'Read web pages by URL',
      exposure: 'deferred',
      namespace: NAMESPACES.web,
      parameters: FETCH_PARAMS as never,
      prepareArguments: fetchArguments as never,
      async execute(_id, raw, signal) {
        const { urls, maxCharacters } = raw as { urls: unknown; maxCharacters?: number };
        const list = (Array.isArray(urls) ? urls : [urls]).slice(0, MAX_URLS).map((u) => checkUrl(String(u)));
        const text = await call('web_fetch_exa', { urls: list, maxCharacters: clamp(maxCharacters, DEFAULT_PAGE_CHARS, MAX_PAGE_CHARS) }, signal);
        return result(text);
      },
    });
  };
}

export default createWeb({ endpoint: EXA_ENDPOINT, enabled: process.env[WEB_ENV] === '1' });
