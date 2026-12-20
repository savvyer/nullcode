/**
 * Registers the MCP servers of Settings → MCP (src/main/mcp.ts) with pi's built-in MCP extension,
 * which connects them. Their secrets arrive in `NULLCODE_MCP` and leave pi's environment at once,
 * as the provider keys do (runtime-env.ts): tool subprocesses and the stdio servers themselves
 * inherit pi's environment. A server's own `env` reaches only that server.
 *
 * Values keep pi's config syntax (src/shared/mcp.ts), so nothing is escaped here. pi resolves them
 * at each connect, against the environment without the secrets.
 *
 * pi re-imports extensions for every runtime it builds, after the variable is gone, so the servers
 * are kept on `globalThis` under a registered symbol for the life of the pi process.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { errorMessage } from '../../src/shared/errors.ts';
import { MCP_ENV, parseLaunchServers, type McpLaunchServer } from '../../src/shared/mcp.ts';

const SERVERS = Symbol.for('nullcode.mcp.servers');

type ServerStash = { [SERVERS]?: McpLaunchServer[] };

export default function mcp(pi: ExtensionAPI): void {
  const stash = globalThis as ServerStash;
  stash[SERVERS] ??= parseLaunchServers(process.env[MCP_ENV]);
  delete process.env[MCP_ENV];
  for (const server of stash[SERVERS]) {
    try {
      pi.registerMcpServer(server.name, server.config as never);
    } catch (error) {
      // An entry pi rejects leaves the other servers working; the message names no secret.
      console.error(`nullcode: MCP server ${server.name} was not registered: ${errorMessage(error)}`);
    }
  }
}
