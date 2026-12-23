/**
 * Parses a pasted `mcpServers` configuration for src/main/mcp.ts. No Node imports: the renderer
 * mock (src/renderer/mock/bridge.ts) runs it too.
 */
import { isRecord } from '../shared/guards.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { isWebUrl } from '../shared/browser.ts';
import { MAX_MCP_SERVERS, MCP_SERVER_NAME, mcpNameKey, plainJson, type McpServerInfo } from '../shared/mcp.ts';

export interface McpSecrets {
  env: Record<string, string>;
  headers: Record<string, string>;
}

export interface ParsedServer extends Omit<McpServerInfo, 'env' | 'headers'>, McpSecrets {}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** RFC 9110 token. */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,256}$/;
const MAX_VALUE = 16 * 1024;
const MAX_ENTRIES = 100;
/** Fields of other clients and of pi that nullcode does not take over: reported, not applied. */
const KNOWN = new Set(['type', 'command', 'args', 'env', 'cwd', 'url', 'headers', 'description', 'timeout', 'enabled', 'disabled']);

const TYPE_FIELD: Record<string, 'command' | 'url'> = { stdio: 'command', http: 'url', 'streamable-http': 'url', streamableHttp: 'url' };

class Skip extends Error {}

function text(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || value.includes('\0')) throw new Skip(`${field} must be a string of 1..${max} characters`);
  return value;
}

function stringMap(value: unknown, field: string, names: RegExp, header: boolean): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Skip(`${field} must be an object of strings`);
  const entries = Object.entries(value);
  if (entries.length > MAX_ENTRIES) throw new Skip(`${field} has more than ${MAX_ENTRIES} entries`);
  const out: Record<string, string> = {};
  for (const [name, raw] of entries) {
    if (!names.test(name)) throw new Skip(`${field} name "${name}" is not valid`);
    // Numbers and booleans appear in copied configurations; the server reads a string either way.
    const v = typeof raw === 'number' || typeof raw === 'boolean' ? String(raw) : raw;
    if (typeof v !== 'string' || v.length > MAX_VALUE || v.includes('\0') || (header && /[\r\n]/.test(v))) throw new Skip(`${field} "${name}" must be a string`);
    // VS Code's and Cursor's form of pi's `${NAME}`.
    out[name] = v.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');
  }
  return out;
}

function parseServer(name: string, raw: unknown, warnings: string[]): ParsedServer {
  if (!MCP_SERVER_NAME.test(name)) throw new Skip('the name may contain only letters, digits, "_" and "-" (at most 64)');
  if (!isRecord(raw)) throw new Skip('the entry must be an object');
  const type = raw['type'];
  if (type === 'sse') throw new Skip('the SSE transport is not supported; servers that offer it usually also serve streamable HTTP, often at /mcp');
  const hasCommand = raw['command'] !== undefined;
  if (hasCommand === (raw['url'] !== undefined)) throw new Skip('the entry needs either command or url');
  if (type !== undefined) {
    const field = typeof type === 'string' ? TYPE_FIELD[type] : undefined;
    if (!field) throw new Skip(`type "${String(type)}" is not supported (stdio or http)`);
    if ((field === 'command') !== hasCommand) throw new Skip(`type "${type}" does not match the entry`);
  }
  const ignored = Object.keys(raw).filter((key) => !KNOWN.has(key));
  if (ignored.length > 0) warnings.push(`${name}: ignored ${ignored.join(', ')}`);

  const server: ParsedServer = { name, enabled: raw['enabled'] !== false && raw['disabled'] !== true, env: {}, headers: {} };
  if (hasCommand) {
    server.command = text(raw['command'], 'command', 4096);
    if (raw['args'] !== undefined) {
      const args = raw['args'];
      if (!Array.isArray(args) || args.length > 256) throw new Skip('args must be an array of at most 256 strings');
      const bad = args.findIndex((arg) => typeof arg !== 'string' || arg.length > 8192 || arg.includes('\0'));
      if (bad >= 0) throw new Skip(`args[${bad}] must be a string`);
      server.args = args as string[];
    }
    if (raw['cwd'] !== undefined) server.cwd = text(raw['cwd'], 'cwd', 4096);
    server.env = stringMap(raw['env'], 'env', ENV_NAME, false);
    if (raw['headers'] !== undefined) warnings.push(`${name}: ignored headers (a command server has none)`);
  } else {
    const url = text(raw['url'], 'url', 4096);
    // Credentials in the URL would be stored in the clear: they belong in `headers`.
    if (!isWebUrl(url)) throw new Skip('url must be an http or https URL without a user name or password');
    server.url = url;
    server.headers = stringMap(raw['headers'], 'headers', HEADER_NAME, true);
    if (raw['env'] !== undefined || raw['args'] !== undefined) warnings.push(`${name}: ignored env and args (a URL server has none)`);
  }
  const description = raw['description'] !== undefined ? text(raw['description'], 'description', 1000).trim() : '';
  if (description) server.description = description;
  if (raw['timeout'] !== undefined) {
    const timeout = raw['timeout'];
    if (typeof timeout === 'number' && timeout > 0 && timeout <= 3600) server.timeout = timeout;
    else warnings.push(`${name}: ignored timeout ${JSON.stringify(timeout)} (it must be seconds in 1..3600)`);
  }
  // pi fills in `${NAME}` in env and headers only and passes everything else on as written.
  const values = [...Object.values(server.env), ...Object.values(server.headers)].flatMap((v) => v.match(/\$\{[^}]*:[^}]*\}/g) ?? []);
  const rest = [server.command, server.cwd, server.url, ...(server.args ?? [])].flatMap((v) => v?.match(/\$\{[^}]+\}/g) ?? []);
  const kept = [...new Set([...values, ...rest])];
  if (kept.length > 0) warnings.push(`${name}: ${kept.join(', ')} is passed on as written; only \${NAME} in env and headers is filled in`);
  return server;
}

/** The `mcpServers` map of a pasted configuration: Claude Desktop, Claude Code and Cursor (`mcpServers`), VS Code (`servers`), or the map alone. */
function serverMap(raw: unknown): Record<string, unknown> {
  if (isRecord(raw)) {
    if (isRecord(raw['mcpServers'])) return raw['mcpServers'];
    if (isRecord(raw['servers'])) return raw['servers'];
    const values = Object.values(raw);
    if (values.length > 0 && values.every((v) => isRecord(v) && ('command' in v || 'url' in v))) return raw;
  }
  throw new AppFailure('invalid-argument', 'expected an object with "mcpServers"');
}

/**
 * Parses a pasted `mcpServers` configuration. An entry that cannot be used is skipped with a
 * warning; the import fails only when no entry is left.
 */
export function parseMcpImport(input: string): { servers: ParsedServer[]; warnings: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(plainJson(input));
  } catch (error) {
    throw new AppFailure('invalid-argument', `not valid JSON: ${errorMessage(error)}`);
  }
  const entries = Object.entries(serverMap(raw));
  if (entries.length > MAX_MCP_SERVERS) throw new AppFailure('invalid-argument', `at most ${MAX_MCP_SERVERS} servers at once`);
  const warnings: string[] = [];
  const servers: ParsedServer[] = [];
  const seen = new Set<string>();
  for (const [name, value] of entries) {
    try {
      if (seen.has(mcpNameKey(name))) throw new Skip('another entry has the same name');
      servers.push(parseServer(name, value, warnings));
      seen.add(mcpNameKey(name));
    } catch (error) {
      if (!(error instanceof Skip)) throw error;
      warnings.push(`${name}: skipped, ${error.message}`);
    }
  }
  if (servers.length === 0) throw new AppFailure('invalid-argument', warnings.length > 0 ? warnings.join('\n') : 'no servers in "mcpServers"');
  return { servers, warnings };
}

/**
 * `existing` with the imported servers: one with the name of an existing server replaces it, the
 * others are appended.
 */
export function mergeServers<T extends { name: string }>(existing: readonly T[], imported: readonly T[]): { next: T[]; added: string[]; replaced: string[] } {
  const next = [...existing];
  const added: string[] = [];
  const replaced: string[] = [];
  for (const server of imported) {
    const at = next.findIndex((s) => mcpNameKey(s.name) === mcpNameKey(server.name));
    if (at >= 0) {
      next[at] = server;
      replaced.push(server.name);
    } else {
      next.push(server);
      added.push(server.name);
    }
  }
  if (next.length > MAX_MCP_SERVERS) throw new AppFailure('invalid-argument', `at most ${MAX_MCP_SERVERS} servers`);
  return { next, added, replaced };
}
