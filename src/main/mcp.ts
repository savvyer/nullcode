/**
 * The MCP servers of Settings → MCP (src/shared/mcp.ts). One file holds them: what the renderer may
 * see in the clear, and each server's `env` and `headers` values as one blob encrypted with the OS
 * secret store, decrypted only to build a pi child's environment.
 */
import { isRecord } from '../shared/guards.ts';
import { Emitter } from '../shared/emitter.ts';
import { AppFailure, errorMessage } from '../shared/errors.ts';
import { MAX_MCP_LAUNCH, MCP_SERVER_NAME, type McpImportResult, type McpLaunchServer, type McpServerInfo } from '../shared/mcp.ts';
import { readJson, writeFileAtomic } from './fs-util.ts';
import { mergeServers, parseMcpImport, type McpSecrets } from './mcp-import.ts';
import { sealSecrets, type SecretCrypto } from './secrets.ts';

interface StoredServer extends McpServerInfo {
  /** Base64 of the encrypted JSON `McpSecrets`; null when the server has none. */
  secret: string | null;
}

function info({ secret: _secret, ...rest }: StoredServer): McpServerInfo {
  return rest;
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
  /** Decrypted secrets by server name; cleared by an import, the only change to them. */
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
    const withSecrets = servers.filter((s) => Object.keys(s.env).length > 0 || Object.keys(s.headers).length > 0);
    const blobs = withSecrets.length > 0 ? await sealSecrets(this.#crypto, withSecrets.map(({ env, headers }) => JSON.stringify({ env, headers } satisfies McpSecrets))) : [];
    const stored = servers.map(({ env, headers, ...rest }): StoredServer => {
      const at = withSecrets.findIndex((s) => s.name === rest.name);
      return { ...rest, env: Object.keys(env), headers: Object.keys(headers), secret: at >= 0 ? blobs[at]! : null };
    });
    const { next, added, replaced } = mergeServers(this.#servers, stored);
    const kept = await (this.#secrets ??= this.#decryptAll());
    const secretChars = (server: StoredServer) => {
      const fresh = withSecrets.find((s) => s.name === server.name);
      return JSON.stringify(fresh ? { env: fresh.env, headers: fresh.headers } : kept.get(server.name) ?? {}).length;
    };
    const size = next.reduce((sum, server) => sum + JSON.stringify(info(server)).length + secretChars(server), 0);
    if (size > MAX_MCP_LAUNCH) throw new AppFailure('too-large', `the MCP servers would take ${size} characters of pi's environment; at most ${MAX_MCP_LAUNCH}`);
    this.#servers = next;
    // The cache would hold the secrets of a replaced server.
    this.#secrets = null;
    await this.#save();
    return { added, replaced, warnings, servers: this.list() };
  }

  async setEnabled(name: string, enabled: boolean): Promise<McpServerInfo[]> {
    const server = this.#find(name);
    if (server.enabled !== enabled) {
      server.enabled = enabled;
      await this.#save();
    }
    return this.list();
  }

  async remove(name: string): Promise<McpServerInfo[]> {
    const server = this.#find(name);
    this.#servers = this.#servers.filter((s) => s !== server);
    await this.#save();
    return this.list();
  }

  /**
   * The enabled servers as pi `mcpServers` entries with their secrets. A server whose secrets fail
   * to decrypt (secret store reset, other user) is left out and reported. Their tools are reached
   * from codemode scripts, like every optional tool (src/shared/tool-namespaces.ts).
   */
  async launchServers(): Promise<McpLaunchServer[]> {
    const secrets = await (this.#secrets ??= this.#decryptAll());
    return this.#servers.flatMap(({ name, enabled, command, args, cwd, url, description, timeout, secret }) => {
      const values = secrets.get(name);
      if (!enabled || (secret && !values)) return [];
      const transport = command !== undefined ? { command, args, cwd, env: values?.env } : { url, headers: values?.headers };
      // JSON drops the fields left undefined, as it does when the entries reach pi.
      const config = JSON.parse(JSON.stringify({ exposure: 'codemode', ...transport, description, timeout })) as Record<string, unknown>;
      return [{ name, config }];
    });
  }

  /** One enabled server as pi gets it. */
  async launchServer(name: string): Promise<McpLaunchServer> {
    this.#find(name);
    const server = (await this.launchServers()).find((s) => s.name === name);
    if (!server) throw new AppFailure('invalid-argument', 'the server is off, or its secrets could not be decrypted: import it again');
    return server;
  }

  #find(name: string): StoredServer {
    const server = this.#servers.find((s) => s.name === name);
    if (!server) throw new AppFailure('not-found', `no MCP server ${name}`);
    return server;
  }

  async #decryptAll(): Promise<Map<string, McpSecrets>> {
    const opened = await Promise.all(this.#servers.filter((s) => s.secret).map(async ({ name, secret }) => {
      try {
        const { result } = await this.#crypto.decryptString(Buffer.from(secret!, 'base64'));
        const parsed = JSON.parse(result) as McpSecrets;
        return [[name, { env: parsed.env ?? {}, headers: parsed.headers ?? {} }] as const];
      } catch (error) {
        console.error(`nullcode: cannot decrypt the secrets of MCP server ${name}: ${errorMessage(error)}`);
        return [];
      }
    }));
    return new Map(opened.flat());
  }

  async #save(): Promise<void> {
    await writeFileAtomic(this.#file, `${JSON.stringify({ version: 1, servers: this.#servers }, null, 2)}\n`);
    this.emit('changed', {});
  }
}
