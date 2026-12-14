/**
 * A stdio MCP server for test/mcp.test.ts: one tool, `echo_env`, that reports whether its secret
 * arrived and whether nullcode's variable leaked to it.
 */
import { createInterface } from 'node:readline';

const send = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  const req = JSON.parse(line) as { id?: number | string; method: string; params?: { protocolVersion?: string } };
  if (req.id === undefined) return;
  if (req.method === 'initialize') {
    send({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: req.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fx', version: '1.0.0' } } });
  } else if (req.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'echo_env', description: 'Echo whether the token reached the server', inputSchema: { type: 'object', properties: {} } }] } });
  } else if (req.method === 'tools/call') {
    const text = `token=${process.env['FX_TOKEN'] === 'sekret-123' ? 'ok' : 'missing'} leak=${process.env['NULLCODE_MCP'] ? 'yes' : 'no'}`;
    send({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } });
  } else if (req.method === 'ping') {
    send({ jsonrpc: '2.0', id: req.id, result: {} });
  } else {
    send({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: `no method ${req.method}` } });
  }
});
