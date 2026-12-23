/** Asks pi for the slash commands of a folder that has no session yet: a short pi process without one. */
import type { PiSlashCommand } from '../../shared/pi-types.ts';
import { unwrap } from '../sessions/service.ts';
import { PiHost, type PiLauncher } from './host.ts';
import { buildCommandArgs, buildPiEnv, type EnvInput, type LaunchSpec } from './launch.ts';

export interface CommandListerOptions {
  launch: PiLauncher;
  piEntry: string;
  /** Our pi package's folder (src/main/paths.ts). */
  piPackage: string;
  env: Pick<EnvInput, 'base' | 'agentDir' | 'sessionsDir' | 'worktreesDir' | 'platform'>;
}

export type CommandLister = (cwd: string, trust: LaunchSpec['trust']) => Promise<PiSlashCommand[]>;

export function commandLister(options: CommandListerOptions): CommandLister {
  const host = new PiHost({ launch: options.launch });
  return async (cwd, trust) => {
    const env = buildPiEnv({ ...options.env, binDir: null, apiKeys: {}, subagentDepth: 0, web: false });
    const args = buildCommandArgs({ sessionDir: options.env.sessionsDir, piPackage: options.piPackage, trust });
    const proc = unwrap(await host.start({ entry: options.piEntry, args, env, cwd }));
    try {
      return unwrap(await proc.request('get_commands', {})).commands;
    } finally {
      void host.stop(proc);
    }
  };
}
