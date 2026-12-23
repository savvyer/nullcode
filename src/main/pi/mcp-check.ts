/** Asks pi whether it can connect an MCP server: a short pi process without a session and with only that server. */
import { AppFailure } from '../../shared/errors.ts';
import { parseMcpStatus, type McpLaunchServer, type McpStatus } from '../../shared/mcp.ts';
import { unwrap } from '../sessions/service.ts';
import type { CommandListerOptions } from './commands.ts';
import { PiHost } from './host.ts';
import { buildMcpCheckArgs, buildPiEnv } from './launch.ts';

/** `npx` and `uvx` may download the server first. */
const CHECK_TIMEOUT_MS = 60_000;

export function mcpChecker(options: CommandListerOptions): (server: McpLaunchServer) => Promise<McpStatus> {
  const host = new PiHost({ launch: options.launch });
  return async (server) => {
    const env = buildPiEnv({ ...options.env, binDir: null, apiKeys: {}, subagentDepth: 0, web: false, mcp: [server] });
    const args = buildMcpCheckArgs({ sessionDir: options.env.sessionsDir, piPackage: options.piPackage });
    const proc = unwrap(await host.start({ entry: options.piEntry, args, env, cwd: options.env.agentDir }));
    let timer: NodeJS.Timeout | undefined;
    let off = () => {};
    try {
      return await new Promise<McpStatus>((resolve, reject) => {
        off = host.on('event', ({ process, event }) => {
          if (process !== proc || event.type !== 'extension_ui_request' || event.method !== 'notify') return;
          const status = parseMcpStatus(server.name, event.message ?? '');
          if (status) resolve(status);
        });
        timer = setTimeout(() => resolve({ state: 'failed', error: `no answer in ${CHECK_TIMEOUT_MS / 1000} s` }), CHECK_TIMEOUT_MS);
        // `/mcp` answers once every server connected or failed.
        proc.request('prompt', { message: '/mcp' }, CHECK_TIMEOUT_MS + 1000).then((r) => {
          if (!r.ok) reject(new AppFailure(r.error.code, r.error.message));
        }, reject);
      });
    } finally {
      clearTimeout(timer);
      off();
      void host.stop(proc);
    }
  };
}
