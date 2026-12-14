/** Asks pi for the llama.cpp server's models: a short pi process without a session, with pi's provider. */
import path from 'node:path';
import { addedKeyEnv, LLAMA_CPP } from '../../shared/api.ts';
import { LLAMA_MODELS_COMMAND, LLAMA_URL_ENV, type LlamaModelsReply } from '../../shared/llama.ts';
import { PiHost, type PiLauncher } from '../pi/host.ts';
import { buildPiEnv, type EnvInput } from '../pi/launch.ts';

export interface LlamaListerOptions {
  launch: PiLauncher;
  piEntry: string;
  /** Our pi package's folder (src/main/paths.ts). */
  piPackage: string;
  env: Pick<EnvInput, 'base' | 'agentDir' | 'sessionsDir' | 'worktreesDir' | 'platform'>;
}

/** @returns pi's llama.cpp models at `address`, as its model registry holds them. */
export function llamaLister(options: LlamaListerOptions): (address: string, key: string | null) => Promise<unknown[]> {
  const host = new PiHost({ launch: options.launch });
  const extension = (name: string) => path.join(options.piPackage, 'extensions', name);
  return async (address, key) => {
    const env = buildPiEnv({ ...options.env, binDir: null, apiKeys: key ? { [addedKeyEnv(LLAMA_CPP)]: key } : {}, subagentDepth: 0, web: false });
    env[LLAMA_URL_ENV] = address;
    const args = ['--session-dir', options.env.sessionsDir, '--no-session', '--no-approve', '--no-skills', '--no-context-files', '--no-extensions', '-e', 'builtin:llama.cpp', '-e', extension('runtime-env.js'), '-e', extension('llama.js')];
    const started = await host.start({ entry: options.piEntry, args, env, cwd: options.env.agentDir });
    if (!started.ok) throw new Error(started.error.message);
    try {
      const reply = await started.value.callExtension(`/${LLAMA_MODELS_COMMAND}`);
      if (!reply.ok) throw new Error(reply.error.message);
      const parsed = JSON.parse(reply.value) as LlamaModelsReply;
      if (!parsed.ok) throw new Error(parsed.error);
      return parsed.models;
    } finally {
      await host.stop(started.value);
    }
  };
}
