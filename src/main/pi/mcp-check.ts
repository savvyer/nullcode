/** Asks pi whether it can connect an MCP server: a short pi process without a session and with only that server. */
import { AppFailure } from '../../shared/errors.ts';
import { isRecord } from '../../shared/guards.ts';
import { parseMcpStatus, type McpLaunchServer, type McpStatus } from '../../shared/mcp.ts';
import { unwrap } from '../sessions/service.ts';
import type { CommandListerOptions } from './commands.ts';
import { PiHost } from './host.ts';
import { buildMcpCheckArgs, buildPiEnv } from './launch.ts';

/** `npx` and `uvx` may download the server first. */
const CHECK_TIMEOUT_MS = 60_000;

/** pi's error ends with what the server printed, which may repeat a value it was given; the window sees only their names. */
export function withoutSecrets(text: string, { config }: McpLaunchServer): string {
  const values = [config['env'], config['headers']].flatMap((v) => (isRecord(v) ? Object.values(v).map(String) : []));
  // `Bearer <token>` may come back as the token alone.
  const parts = values.flatMap((v) => [v, ...v.split(/\s+/)]).filter((v) => v.length >= 3).sort((a, b) => b.length - a.length);
  return parts.reduce((out, part) => out.replaceAll(part, '•••'), text);
}

export function mcpChecker(options: CommandListerOptions): (server: McpLaunchServer) => Promise<McpStatus> {
  const host = new PiHost({ launch: options.launch });
  return async (server) => {
    const env = buildPiEnv({ ...options.env, base: await options.env.base, binDir: null, apiKeys: {}, subagentDepth: 0, web: false, mcp: [server] });
    const args = buildMcpCheckArgs({ sessionDir: options.env.sessionsDir, piPackage: options.piPackage });
    const proc = unwrap(await host.start({ entry: options.piEntry, args, env, cwd: options.env.agentDir }));
    let timer: NodeJS.Timeout | undefined;
    let off = () => {};
    try {
      return await new Promise<McpStatus>((resolve, reject) => {
        off = host.on('event', ({ process, event }) => {
          if (process !== proc || event.type !== 'extension_ui_request' || event.method !== 'notify') return;
          const status = parseMcpStatus(server.name, event.message ?? '');
          if (status) resolve(status.state === 'failed' ? { ...status, error: withoutSecrets(status.error, server) } : status);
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
