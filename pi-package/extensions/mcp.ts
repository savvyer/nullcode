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
 *
 * A prompt waits for the servers still connecting: pi lists one as connecting in the `codemode`
 * section and changes the line once it is there, a prompt cache miss. pi's codemode and MCP
 * extensions write their sections after this one waited (their order in src/main/pi/launch.ts).
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { errorMessage } from '../../src/shared/errors.ts';
import { MCP_ENV, parseLaunchServers, type McpLaunchServer } from '../../src/shared/mcp.ts';

const SERVERS = Symbol.for('nullcode.mcp.servers');

type ServerStash = { [SERVERS]?: McpLaunchServer[] };

/** As pi's first prompt waits for servers whose tools are declared (pi 1.10.0). */
const CONNECT_WAIT_MS = 10_000;

export default function mcp(pi: ExtensionAPI): void {
  pi.on('before_agent_start', async () => {
    const pending = pi.getPendingNamespaces();
    if (pending.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    const limit = new Promise((resolve) => { timer = setTimeout(resolve, CONNECT_WAIT_MS); });
    await Promise.race([Promise.allSettled(pending.map(({ ready }) => ready)), limit]);
    clearTimeout(timer);
  });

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
