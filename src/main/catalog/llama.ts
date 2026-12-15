/** Asks pi for the llama.cpp server's models: a short pi process without a session, with pi's provider. */
import { setTimeout as sleep } from 'node:timers/promises';
import { addedKeyEnv, LLAMA_CPP } from '../../shared/api.ts';
import { parseExtensionReply } from '../../shared/extension-rpc.ts';
import { isRecord } from '../../shared/guards.ts';
import { LLAMA_MODELS_COMMAND, LLAMA_URL_ENV, type LlamaModelsReply } from '../../shared/llama.ts';
import { PiHost, type PiLauncher } from '../pi/host.ts';
import { buildListerArgs, buildPiEnv, type EnvInput } from '../pi/launch.ts';
import { unwrap } from '../sessions/service.ts';
import { fetchJson, type FetchLike } from '../http.ts';

const MAX_LIST_BYTES = 8 * 1024 * 1024;
/** A large model from a slow disk takes minutes. */
const LOAD_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 500;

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
  const list = async (address: string, key: string | null): Promise<unknown[]> => {
    const env = buildPiEnv({ ...options.env, binDir: null, apiKeys: key ? { [addedKeyEnv(LLAMA_CPP)]: key } : {}, subagentDepth: 0, web: false });
    env[LLAMA_URL_ENV] = address;
    const args = buildListerArgs({ sessionDir: options.env.sessionsDir, piPackage: options.piPackage });
    const proc = unwrap(await host.start({ entry: options.piEntry, args, env, cwd: options.env.agentDir }));
    try {
      const text = unwrap(await proc.callExtension(`/${LLAMA_MODELS_COMMAND}`));
      return parseExtensionReply<Extract<LlamaModelsReply, { ok: true }>, 'fetch'>(text, { fetch: 'network' }, 'llama.cpp').models;
    } finally {
      // The models are in hand: the settings do not wait for pi to exit.
      void host.stop(proc);
    }
  };
  // One at a time: each run writes the list into pi's store, where the last one asked must win.
  let last: Promise<unknown> = Promise.resolve();
  return (address, key) => {
    const run = last.then(() => list(address, key));
    last = run.catch(() => {});
    return run;
  };
}

/**
 * Loads a model in the llama.cpp router, as pi's `/llama` does, and waits until it runs: pi reads a
 * model's thinking levels only while it is loaded. Loaded already is done.
 */
export async function loadLlamaModel(fetch: FetchLike, address: string, key: string | null, id: string): Promise<void> {
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  const status = async (): Promise<Record<string, unknown> | undefined> => {
    const body = await fetchJson(fetch, `${address}/models`, { accept: 'application/json', headers, maxBytes: MAX_LIST_BYTES });
    const entry = isRecord(body) && Array.isArray(body['data']) ? (body['data'] as unknown[]).find((m) => isRecord(m) && m['id'] === id) : undefined;
    return isRecord(entry) && isRecord(entry['status']) ? entry['status'] : undefined;
  };
  const loaded = (s: Record<string, unknown> | undefined) => s?.['value'] === 'loaded' || s?.['value'] === 'sleeping';
  const first = await status();
  if (!first) throw new Error(`${id} is not on the server`);
  if (loaded(first)) return;
  const response = await fetch(`${address}/models/load`, {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    redirect: 'error',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: id }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`loading ${id}: HTTP ${response.status}`);
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    await sleep(POLL_MS);
    const current = await status();
    if (loaded(current)) return;
    if (current?.['failed'] === true) throw new Error(`${id} did not load${typeof current['exit_code'] === 'number' ? ` (exit code ${current['exit_code']})` : ''}`);
  }
  throw new Error(`${id} did not load in time`);
}
