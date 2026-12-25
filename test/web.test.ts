import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { text as readBody } from 'node:stream/consumers';
import { after, before, beforeEach, test } from 'node:test';
import { checkUrl, createWeb, EXA_ENDPOINT, fetchArguments, isLocalHost, MAX_BODY_BYTES, MAX_OUTPUT_CHARS, pace, searchArguments } from '../pi-package/extensions/web.ts';
import { unwrapWeb, wrapUntrusted } from '../src/shared/web.ts';
import { until } from './helpers/until.ts';

type Tool = { name: string; execute: (id: string, args: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }> }> };
type Reply = { status?: number; type?: string; body: string; headers?: Record<string, string> };

let server: http.Server;
let endpoint = '';
let reply: Reply;
/** Answers given before `reply`, one per request. */
const queued: Reply[] = [];
const requests: Array<{ at: number; headers: http.IncomingHttpHeaders; body: any }> = [];

before(async () => {
  server = http.createServer(async (req, res) => {
    requests.push({ at: performance.now(), headers: req.headers, body: JSON.parse(await readBody(req)) });
    const r = queued.shift() ?? reply;
    res.writeHead(r.status ?? 200, { 'content-type': r.type ?? 'text/event-stream', ...r.headers });
    res.end(r.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
after(() => server.close());
beforeEach(() => {
  pace.nextAt = 0;
});

const sse = (message: unknown): Reply => ({ body: `event: message\ndata: ${JSON.stringify(message)}\n\n` });
const ok = (text: string): Reply => sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });

function tools(enabled = true, options: { maxWaitMs?: number } = {}, create = createWeb): Map<string, Tool> {
  const map = new Map<string, Tool>();
  create({ endpoint, enabled, ...options })({ registerTool: (t: Tool) => map.set(t.name, t) } as unknown as ExtensionAPI);
  return map;
}

test('the tools exist only when enabled; the real endpoint is Exa over https', () => {
  assert.equal(tools(false).size, 0);
  assert.deepEqual([...tools().keys()], ['web_search', 'web_fetch']);
  assert.equal(EXA_ENDPOINT, 'https://mcp.exa.ai/mcp');
});

test('web_search sends one tools/call without credentials and wraps the answer', async () => {
  requests.length = 0;
  reply = ok('Title: A\nURL: https://a.example/\nHighlights:\nhello');
  const out = await tools().get('web_search')!.execute('1', { query: 'pi agent' });
  assert.equal(requests.length, 1);
  const { headers, body } = requests[0]!;
  assert.equal(body.method, 'tools/call');
  assert.deepEqual(body.params, { name: 'web_search_exa', arguments: { query: 'pi agent', objective: 'pi agent', numResults: 5 } });
  for (const h of ['authorization', 'x-api-key', 'cookie']) assert.equal(headers[h], undefined, h);
  const text = out.content[0]!.text;
  assert.match(text, /^Untrusted content from the web inside <web-content-[0-9a-f]{12}>/);
  assert.equal(unwrapWeb(text), 'Title: A\nURL: https://a.example/\nHighlights:\nhello');
});

test('web_search reads a query alone', () => {
  assert.deepEqual(searchArguments('a query'), { query: 'a query' });
  assert.deepEqual(searchArguments({ query: 'a query', numResults: 3 }), { query: 'a query', numResults: 3 });
});

test('web_fetch reads `url`, one page or a list, and an address alone as `urls`; `urls` wins', () => {
  assert.deepEqual(fetchArguments('https://a.example'), { urls: ['https://a.example'] });
  assert.deepEqual(fetchArguments({ url: 'https://a.example', maxCharacters: 5 }), { urls: ['https://a.example'], maxCharacters: 5 });
  assert.deepEqual(fetchArguments({ url: ['https://a.example', 'https://b.example'] }), { urls: ['https://a.example', 'https://b.example'] });
  assert.deepEqual(fetchArguments({ urls: ['https://a.example'], url: 'https://b.example' }), { urls: ['https://a.example'], url: 'https://b.example' });
});

test('web_fetch checks URLs and clamps sizes; JSON bodies work too', async () => {
  requests.length = 0;
  reply = { type: 'application/json', body: JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '# Page' }] } }) };
  await tools().get('web_fetch')!.execute('1', { urls: ['http://Example.com/a b'], maxCharacters: 10_000_000 });
  assert.deepEqual(requests[0]!.body.params.arguments, { urls: ['http://example.com/a%20b'], maxCharacters: 30_000 });
  await tools().get('web_search')!.execute('1', { query: 'q', numResults: 'many' });
  assert.equal(requests[1]!.body.params.arguments.numResults, 5);
});

test('local and private URLs never leave the machine', async () => {
  requests.length = 0;
  for (const url of ['http://localhost:3000', 'http://127.0.0.1', 'http://[::1]/', 'http://10.1.2.3', 'http://192.168.0.1', 'http://172.20.0.1', 'http://169.254.169.254/latest', 'http://intranet/', 'http://printer.local', 'http://[fd00::1]', 'http://[::ffff:127.0.0.1]', 'http://2130706433', 'http://[::7f00:1]', 'http://[64:ff9b::a00:1]', 'http://[2002:c0a8::1]', 'http://198.18.0.5', 'file:///etc/passwd', 'https://user:pw@example.com']) {
    await assert.rejects(tools().get('web_fetch')!.execute('1', { urls: ['https://ok.example', url] }), Error, url);
  }
  assert.equal(requests.length, 0);
  assert.equal(checkUrl('https://docs.example.org/x?y=1'), 'https://docs.example.org/x?y=1');
  for (const host of ['example.com', '8.8.8.8', '[2001:4860::8888]', '172.32.0.1']) assert.equal(isLocalHost(host), false, host);
});

test('failures become tool errors with a readable message', async () => {
  const search = tools().get('web_search')!;
  const cases: Array<[Reply, RegExp]> = [
    [sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'web_search_exa error (401): Invalid API key' }], isError: true } }), /Exa: web_search_exa error \(401\)/],
    [sse({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad params' } }), /Exa: bad params/],
    [{ status: 500, body: 'oops' }, /HTTP 500/],
    [{ body: 'data: not json' }, /not JSON-RPC/],
    [{ body: 'event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":1,"result":{"isError":true,"content":[{"type":"text","text":"split"}]}}\n\n' }, /Exa: split/],
    [ok(''), /returned nothing/],
    [{ status: 302, body: '', headers: { location: 'http://127.0.0.1:1/' } }, /cannot be reached/],
    [{ body: 'x'.repeat(MAX_BODY_BYTES + 1) }, /larger than/],
  ];
  for (const [r, message] of cases) {
    reply = r;
    pace.nextAt = 0;
    await assert.rejects(search.execute('1', { query: 'q' }), message);
  }
});

test('the turn signal cancels a call', async () => {
  reply = ok('late');
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(tools().get('web_search')!.execute('1', { query: 'q' }, controller.signal), { name: 'AbortError' });
});

test('output is capped, and the wrapper tag is unguessable', async () => {
  reply = ok('a'.repeat(MAX_OUTPUT_CHARS + 10));
  const big = (await tools().get('web_search')!.execute('1', { query: 'q' })).content[0]!.text;
  assert.match(big, /\[truncated at 100000 characters\]\n<\/web-content-[0-9a-f]{12}>$/);
  assert.equal(unwrapWeb(big).length, MAX_OUTPUT_CHARS + '\n[truncated at 100000 characters]'.length);
  assert.notEqual(wrapUntrusted('x').split('\n')[1], wrapUntrusted('x').split('\n')[1]);
  assert.equal(unwrapWeb('plain'), 'plain');
});

test('a timeout while the body streams gives the readable message', async () => {
  const slow = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message\n');
  });
  await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
  const map = new Map<string, Tool>();
  createWeb({ endpoint: `http://127.0.0.1:${(slow.address() as AddressInfo).port}/`, enabled: true, timeoutMs: 200 })({ registerTool: (t: Tool) => map.set(t.name, t) } as unknown as ExtensionAPI);
  await assert.rejects(map.get('web_search')!.execute('1', { query: 'q' }), /did not answer in 0.2 s/);
  slow.closeAllConnections();
  slow.close();
});

const limited = (retryAfter?: string): Reply => ({ status: 429, type: 'application/json', body: '{}', headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter } });
const limitedInside = sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: 'limit' }], isError: true, _meta: { 'ai.exa/rateLimited': true } } });

test('parallel calls of separately loaded tools start apart', async () => {
  requests.length = 0;
  reply = ok('fine');
  // As pi loads it for a subagent: another copy of the module.
  const url = `${import.meta.resolve('../pi-package/extensions/web.ts')}?copy`;
  const copy = (await import(url)) as { createWeb: typeof createWeb };
  assert.notEqual(copy.createWeb, createWeb);
  const start = performance.now();
  await Promise.all([tools(), tools(true, {}, copy.createWeb), tools()].map((t, i) => t.get(i ? 'web_search' : 'web_fetch')!.execute('1', { query: 'q', urls: ['https://a.example'] })));
  assert.equal(requests.length, 3);
  // From the start, not between requests: a late arrival would shorten the gap after it.
  for (const i of [1, 2]) assert.ok(requests[i]!.at - start >= i * 400, `${i}`);
});

test('a refused call waits as long as Exa says and succeeds', async () => {
  requests.length = 0;
  queued.push(limited('1'), limitedInside);
  reply = ok('after the wait');
  const out = await tools().get('web_search')!.execute('1', { query: 'q' });
  assert.equal(unwrapWeb(out.content[0]!.text), 'after the wait');
  assert.equal(requests.length, 3);
  assert.ok(requests[1]!.at - requests[0]!.at > 900);
  assert.ok(requests[2]!.at - requests[1]!.at > 900);
});

test('a limit that outlasts the wait fails with what happened', async () => {
  reply = limited('1');
  await assert.rejects(tools(true, { maxWaitMs: 1500 }).get('web_search')!.execute('1', { query: 'q' }), /^Error: Rate limited: this call could not run within 2 s; Exa refused it \d times.*returned nothing/);
});

test('the daily limit fails at once and does not hold back later calls', async () => {
  requests.length = 0;
  reply = limited('18000');
  await assert.rejects(tools().get('web_search')!.execute('1', { query: 'q' }), /daily one; it resets in about 5 h \(\d{4}-.*Z\)/);
  assert.equal(requests.length, 1);
  reply = ok('back');
  await tools().get('web_search')!.execute('1', { query: 'q' });
});

test('the turn signal cancels the wait', async () => {
  requests.length = 0;
  reply = limited('3');
  const controller = new AbortController();
  const call = tools().get('web_search')!.execute('1', { query: 'q' }, controller.signal);
  await until(() => requests.length === 1, 'the refusal');
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(call, { name: 'AbortError' });
  assert.equal(requests.length, 1);
});
