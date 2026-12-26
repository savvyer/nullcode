/**
 * MCP servers the user imported in Settings → MCP (src/main/mcp.ts keeps them). pi connects them
 * through its built-in MCP extension; pi-package/extensions/mcp.ts registers them in every pi process.
 *
 * Every `env` and `headers` value counts as a secret: it is stored encrypted, and the renderer sees
 * only its name. Values keep pi's config syntax (`${VAR}`, a leading `!command`), as in pi's own
 * `mcp.json`, so a configuration copied from another client works the same here.
 */
import { isRecord } from './guards.ts';

/** Carries the enabled servers, with their secrets, to pi-package/extensions/mcp.ts, which removes it from pi's environment. */
export const MCP_ENV = 'NULLCODE_MCP';

/** pi's rule (`mcp.md`): tool names are built from it. */
export const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const MAX_MCP_SERVERS = 50;
/**
 * Characters the servers may take in `MCP_ENV`, counted for every stored server: Windows limits a
 * process's whole environment block to 32,767 characters, and pi gets the user's environment too.
 */
export const MAX_MCP_LAUNCH = 16 * 1024;
/** Longest import text: a whole `mcpServers` file of another client. */
export const MAX_MCP_IMPORT = 256 * 1024;

export interface McpServerInfo {
  name: string;
  enabled: boolean;
  /** Exactly one of `command` (stdio) and `url` (streamable HTTP) is set. */
  command?: string;
  args?: string[];
  cwd?: string;
  url?: string;
  description?: string;
  /** Seconds. */
  timeout?: number;
  /** Names of the `env` variables; their values are secrets. */
  env: string[];
  /** Names of the `headers`; their values are secrets. */
  headers: string[];
}

export interface McpImportResult {
  added: string[];
  /** Imported under the name of a server that existed: it was replaced. */
  replaced: string[];
  /** Entries skipped and fields ignored, one line each. */
  warnings: string[];
  servers: McpServerInfo[];
}

/** One server as pi-package/extensions/mcp.ts gets it in `MCP_ENV`: an `mcpServers` entry of pi. */
export interface McpLaunchServer {
  name: string;
  config: Record<string, unknown>;
}

export type McpStatus = { state: 'connected'; tools: number } | { state: 'needs-auth' } | { state: 'failed'; error: string };

/** One server's state in what pi's `/mcp` prints (pi 1.11.0 `formatStatus`); null when the text is about something else. */
export function parseMcpStatus(name: string, text: string): McpStatus | null {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => line.startsWith(`${name}: `));
  if (at < 0) {
    const config = lines.find((line) => line.startsWith('config error: '));
    return config ? { state: 'failed', error: config.slice('config error: '.length) } : null;
  }
  const state = lines[at]!.slice(name.length + 2);
  const tools = /^connected, (\d+) tools/.exec(state);
  if (tools) return { state: 'connected', tools: Number(tools[1]) };
  if (state.startsWith('needs sign-in')) return { state: 'needs-auth' };
  const error: string[] = [];
  for (let i = at + 1; lines[i]?.startsWith('    '); i++) error.push(lines[i]!.slice(4));
  return { state: 'failed', error: error.join('\n').trim() || state };
}

/** The servers in pi's one notice about those that did not connect at startup (pi 1.11.0 `reportProblems`); none when the text is another notice. */
export function failedMcpServers(text: string): string[] {
  const [head, ...lines] = text.split('\n');
  return head === 'MCP servers need attention:' ? lines.flatMap((line) => /^ {2}([\w-]+): (?:failed|needs sign-in)/.exec(line)?.[1] ?? []) : [];
}

/** The value of `MCP_ENV` as the extension reads it; entries of another shape are dropped. */
export function parseLaunchServers(text: string | undefined): McpLaunchServer[] {
  if (!text) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.filter((entry): entry is McpLaunchServer => isRecord(entry) && typeof entry['name'] === 'string' && MCP_SERVER_NAME.test(entry['name']) && isRecord(entry['config']));
}

/**
 * JSON with comments and trailing commas (VS Code's and Cursor's files) as plain JSON. They become
 * spaces, so an error's position is the same in both.
 */
export function plainJson(text: string): string {
  const blank = (part: string) => part.replace(/[^\n]/g, ' ');
  return text
    .replace(/"(?:[^"\\\n]|\\.)*"|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (m.startsWith('"') ? m : blank(m)))
    .replace(/"(?:[^"\\\n]|\\.)*"|,(?=\s*[}\]])/g, (m) => (m === ',' ? ' ' : m));
}

/** pi treats names that differ only in `-` and `_` as one server. */
export function mcpNameKey(name: string): string {
  return name.replace(/-/g, '_');
}

/** A tool of pi's MCP extension: a server tool (`mcp__<server>__<tool>`) or a resource tool (pi 1.11.0 `isMcpToolName`). */
export function isMcpTool(name: string): boolean {
  return name.startsWith('mcp__') || name === 'list_mcp_resources' || name === 'list_mcp_resource_templates' || name === 'read_mcp_resource';
}
