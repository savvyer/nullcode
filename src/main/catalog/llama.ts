/** Asks pi for the llama.cpp server's models: a short pi process without a session, with pi's provider. */
import { storedKeyEnv, LLAMA_CPP } from '../../shared/api.ts';
import { encodeArg, parseExtensionReply } from '../../shared/extension-rpc.ts';
import { LLAMA_LOAD_TIMEOUT_MS, LLAMA_MODELS_COMMAND, LLAMA_URL_ENV, type LlamaModelsReply } from '../../shared/llama.ts';
import { PiHost, type PiLauncher } from '../pi/host.ts';
import { buildListerArgs, buildPiEnv, type EnvInput } from '../pi/launch.ts';
import { unwrap } from '../sessions/service.ts';

export interface LlamaListerOptions {
  launch: PiLauncher;
  piEntry: string;
  /** Our pi package's folder (src/main/paths.ts). */
  piPackage: string;
  env: Pick<EnvInput, 'base' | 'agentDir' | 'sessionsDir' | 'worktreesDir' | 'platform'>;
}

/** @returns pi's llama.cpp models at `address`, as its model registry holds them, after loading `load` when given. */
export function llamaLister(options: LlamaListerOptions): (address: string, key: string | null, load?: string) => Promise<unknown[]> {
  const host = new PiHost({ launch: options.launch });
  const list = async (address: string, key: string | null, load?: string): Promise<unknown[]> => {
    const env = buildPiEnv({ ...options.env, binDir: null, apiKeys: key ? { [storedKeyEnv(LLAMA_CPP)]: key } : {}, subagentDepth: 0, web: false });
    env[LLAMA_URL_ENV] = address;
    const args = buildListerArgs({ sessionDir: options.env.sessionsDir, piPackage: options.piPackage });
    const proc = unwrap(await host.start({ entry: options.piEntry, args, env, cwd: options.env.agentDir }));
    try {
      const text = unwrap(await (load ? proc.callExtension(`/${LLAMA_MODELS_COMMAND}`, [encodeArg(load)], LLAMA_LOAD_TIMEOUT_MS + 60_000) : proc.callExtension(`/${LLAMA_MODELS_COMMAND}`)));
      return parseExtensionReply<Extract<LlamaModelsReply, { ok: true }>, 'fetch'>(text, { fetch: 'network' }, 'llama.cpp').models;
    } finally {
      // The models are in hand: the settings do not wait for pi to exit.
      void host.stop(proc);
    }
  };
  // One at a time: each run writes the list into pi's store, where the last one asked must win.
  let last: Promise<unknown> = Promise.resolve();
  return (address, key, load) => {
    const run = last.then(() => list(address, key, load));
    last = run.catch(() => {});
    return run;
  };
}
