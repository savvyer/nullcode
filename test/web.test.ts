/** pi-extensions/web.ts against a local fake of Exa's MCP server. */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { text as readBody } from 'node:stream/consumers';
import { after, before, test } from 'node:test';
import { checkUrl, createWeb, EXA_ENDPOINT, isLocalHost, MAX_BODY_BYTES, MAX_OUTPUT_CHARS } from '../pi-extensions/web.ts';
import { unwrapWeb, wrapUntrusted } from '../src/shared/web.ts';

type Tool = { name: string; execute: (id: string, args: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }> }> };
type Reply = { status?: number; type?: string; body: string; headers?: Record<string, string> };

let server: http.Server;
let endpoint = '';
let reply: Reply;
const requests: Array<{ headers: http.IncomingHttpHeaders; body: any }> = [];

before(async () => {
  server = http.createServer(async (req, res) => {
    requests.push({ headers: req.headers, body: JSON.parse(await readBody(req)) });
    res.writeHead(reply.status ?? 200, { 'content-type': reply.type ?? 'text/event-stream', ...reply.headers });
    res.end(reply.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
after(() => server.close());

const sse = (message: unknown): Reply => ({ body: `event: message\ndata: ${JSON.stringify(message)}\n\n` });
const ok = (text: string): Reply => sse({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text }] } });

function tools(enabled = true): Map<string, Tool> {
  const map = new Map<string, Tool>();
  createWeb({ endpoint, enabled })({ registerTool: (t: Tool) => map.set(t.name, t) } as unknown as ExtensionAPI);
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
    [{ status: 429, body: '' }, /rate limit/],
    [{ status: 500, body: 'oops' }, /HTTP 500/],
    [{ body: 'data: not json' }, /not JSON-RPC/],
    [{ body: 'event: message\ndata: {"jsonrpc":"2.0",\ndata: "id":1,"result":{"isError":true,"content":[{"type":"text","text":"split"}]}}\n\n' }, /Exa: split/],
    [ok(''), /returned nothing/],
    [{ status: 302, body: '', headers: { location: 'http://127.0.0.1:1/' } }, /cannot be reached/],
    [{ body: 'x'.repeat(MAX_BODY_BYTES + 1) }, /larger than/],
  ];
  for (const [r, message] of cases) {
    reply = r;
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
