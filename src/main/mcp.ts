/**
 * The MCP servers of Settings → MCP (src/shared/mcp.ts). One file holds them: what the renderer may
 * see in the clear, and each server's `env` and `headers` values as one blob encrypted with the OS
 * secret store, decrypted only to build a pi child's environment.
 */
import { isRecord } from '../shared/guards.ts';
import { Emitter } from '../shared/emitter.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { MAX_MCP_SERVERS, MCP_SERVER_NAME, mcpNameKey, type McpImportResult, type McpLaunchServer, type McpServerInfo } from '../shared/mcp.ts';
import { readJson, writeFileAtomic } from './fs-util.ts';
import { parseMcpImport, type McpSecrets } from './mcp-import.ts';
import type { SecretCrypto } from './secrets.ts';

interface StoredServer extends McpServerInfo {
  /** Base64 of the encrypted JSON `McpSecrets`; null when the server has none. */
  secret: string | null;
}

function info(stored: StoredServer): McpServerInfo {
  const { secret: _secret, ...rest } = stored;
  return { ...rest, env: [...rest.env], headers: [...rest.headers], ...(rest.args ? { args: [...rest.args] } : {}) };
}

function readStored(value: unknown): StoredServer | null {
  if (!isRecord(value) || typeof value['name'] !== 'string' || !MCP_SERVER_NAME.test(value['name'])) return null;
  const strings = (v: unknown) => (Array.isArray(v) && v.every((s) => typeof s === 'string') ? (v as string[]) : null);
  const env = strings(value['env']);
  const headers = strings(value['headers']);
  const hasCommand = typeof value['command'] === 'string';
  if (!env || !headers || hasCommand === (typeof value['url'] === 'string')) return null;
  const out: StoredServer = { name: value['name'], enabled: value['enabled'] !== false, env, headers, secret: typeof value['secret'] === 'string' ? value['secret'] : null };
  if (hasCommand) out.command = value['command'] as string;
  else out.url = value['url'] as string;
  const args = strings(value['args']);
  if (args) out.args = args;
  for (const key of ['cwd', 'description'] as const) if (typeof value[key] === 'string') out[key] = value[key];
  if (typeof value['timeout'] === 'number') out.timeout = value['timeout'];
  return out;
}

export class McpStore extends Emitter<{ changed: Record<string, never> }> {
  readonly #file: string;
  readonly #crypto: SecretCrypto;
  #servers: StoredServer[] = [];
  /** Decrypted secrets by server name; cleared when the servers change. */
  #secrets: Promise<Map<string, McpSecrets>> | null = null;

  constructor(file: string, crypto: SecretCrypto) {
    super();
    this.#file = file;
    this.#crypto = crypto;
  }

  async load(): Promise<void> {
    const raw = await readJson(this.#file);
    this.#secrets = null;
    this.#servers = isRecord(raw) && Array.isArray(raw['servers']) ? raw['servers'].map(readStored).filter((s): s is StoredServer => s !== null) : [];
  }

  list(): McpServerInfo[] {
    return this.#servers.map(info);
  }

  /** Adds the servers of a pasted configuration; one with the name of an existing server replaces it. */
  async import(input: string): Promise<McpImportResult> {
    const { servers, warnings } = parseMcpImport(input);
    const result: McpImportResult = { added: [], replaced: [], warnings, servers: [] };
    const next = [...this.#servers];
    for (const server of servers) {
      const { env, headers, ...rest } = server;
      const hasSecrets = Object.keys(env).length > 0 || Object.keys(headers).length > 0;
      if (hasSecrets && !(await this.#crypto.isEncryptionAvailable())) throw new AppFailure('encryption-unavailable', 'the OS secret store is not available');
      const secret = hasSecrets ? (await this.#crypto.encryptString(JSON.stringify({ env, headers } satisfies McpSecrets))).toString('base64') : null;
      const stored: StoredServer = { ...rest, env: Object.keys(env), headers: Object.keys(headers), secret };
      const at = next.findIndex((s) => mcpNameKey(s.name) === mcpNameKey(server.name));
      if (at >= 0) {
        next[at] = stored;
        result.replaced.push(server.name);
      } else {
        if (next.length >= MAX_MCP_SERVERS) throw new AppFailure('invalid-argument', `at most ${MAX_MCP_SERVERS} servers`);
        next.push(stored);
        result.added.push(server.name);
      }
    }
    this.#servers = next;
    await this.#changed();
    result.servers = this.list();
    return result;
  }

  async setEnabled(name: string, enabled: boolean): Promise<McpServerInfo[]> {
    const server = this.#find(name);
    if (server.enabled !== enabled) {
      server.enabled = enabled;
      await this.#changed();
    }
    return this.list();
  }

  async remove(name: string): Promise<McpServerInfo[]> {
    const server = this.#find(name);
    this.#servers = this.#servers.filter((s) => s !== server);
    await this.#changed();
    return this.list();
  }

  /**
   * The enabled servers as pi `mcpServers` entries with their secrets. A server whose secrets fail
   * to decrypt (secret store reset, other user) is left out and reported.
   * @param exposure How the model reaches the tools: `codemode` scripts, or `deferred` for `tool_search` when codemode is off.
   */
  async launchServers(exposure: 'codemode' | 'deferred'): Promise<McpLaunchServer[]> {
    const secrets = await (this.#secrets ??= this.#decryptAll());
    const out: McpLaunchServer[] = [];
    for (const server of this.#servers) {
      if (!server.enabled) continue;
      const values = secrets.get(server.name);
      if (server.secret && !values) continue;
      const config: Record<string, unknown> = { exposure };
      if (server.command !== undefined) {
        config['command'] = server.command;
        if (server.args) config['args'] = server.args;
        if (server.cwd) config['cwd'] = server.cwd;
        if (values && Object.keys(values.env).length > 0) config['env'] = values.env;
      } else {
        config['url'] = server.url;
        if (values && Object.keys(values.headers).length > 0) config['headers'] = values.headers;
      }
      if (server.description) config['description'] = server.description;
      if (server.timeout !== undefined) config['timeout'] = server.timeout;
      out.push({ name: server.name, config });
    }
    return out;
  }

  #find(name: string): StoredServer {
    const server = this.#servers.find((s) => s.name === name);
    if (!server) throw new AppFailure('not-found', `no MCP server ${name}`);
    return server;
  }

  async #decryptAll(): Promise<Map<string, McpSecrets>> {
    const out = new Map<string, McpSecrets>();
    for (const server of this.#servers) {
      if (!server.secret) continue;
      try {
        const { result } = await this.#crypto.decryptString(Buffer.from(server.secret, 'base64'));
        const parsed = JSON.parse(result) as McpSecrets;
        out.set(server.name, { env: parsed.env ?? {}, headers: parsed.headers ?? {} });
      } catch (error) {
        console.error(`nullcode: cannot decrypt the secrets of MCP server ${server.name}: ${errorMessage(error)}`);
      }
    }
    return out;
  }

  async #changed(): Promise<void> {
    this.#secrets = null;
    await writeFileAtomic(this.#file, `${JSON.stringify({ version: 1, servers: this.#servers }, null, 2)}\n`);
    this.emit('changed', {});
  }
}
