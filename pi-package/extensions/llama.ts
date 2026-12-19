/**
 * What pi's built-in llama.cpp provider needs inside nullcode. The models, their context and
 * thinking levels and the requests are all pi's; this only hands it the server's address and key,
 * makes it fetch its list, which pi never does in RPC mode by itself, loads a model on request
 * (pi reads a model's thinking levels only while it is loaded), and says "off" in a way a server
 * preset cannot contradict.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { storedKeyEnv, LLAMA_CPP } from '../../src/shared/api.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { decodeArg, NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { LLAMA_LOAD_TIMEOUT_MS, LLAMA_MODELS_COMMAND, LLAMA_URL_ENV, type LlamaModelsReply } from '../../src/shared/llama.ts';
import { readAddedFile, storedKey } from './runtime-env.ts';

const FETCH_TIMEOUT_MS = 10_000;
const FETCH_ATTEMPTS = 3;

type Provider = NonNullable<ReturnType<ExtensionContext['modelRegistry']['getProvider']>>;
type StreamOptions = NonNullable<Parameters<Provider['streamSimple']>[2]>;
type PayloadModel = Parameters<NonNullable<StreamOptions['onPayload']>>[1];

/**
 * For a template with effort levels but no "none" among them, pi says off with `enable_thinking`
 * alone. A server preset with `--reasoning-effort` then adds its effort, and templates such as
 * Qwen4's reject the pair (HTTP 500). llama.cpp's own `reasoning_effort: "none"` overrides the preset.
 * On the provider, since summaries do not pass an extension's `before_provider_request`.
 */
function sayingOff<T extends Pick<StreamOptions, 'onPayload'>>(options: T | undefined): T {
  return {
    ...options,
    onPayload: async (payload: unknown, model: PayloadModel) => {
      const next = (await options?.onPayload?.(payload, model)) ?? payload;
      if (!isRecord(next) || next['reasoning_effort'] !== undefined) return next;
      const kwargs = next['chat_template_kwargs'];
      if (!isRecord(kwargs) || kwargs['enable_thinking'] !== false || kwargs['reasoning_effort'] !== undefined) return next;
      return { ...next, reasoning_effort: 'none' };
    },
  } as T;
}

export default function llama(pi: ExtensionAPI): void {
  // The lister sets the address; a session takes it from the file. An inherited one never gets
  // here: buildPiEnv drops it.
  const address = process.env[LLAMA_URL_ENV] ?? storedAddress();
  if (address) process.env[LLAMA_URL_ENV] = address;

  // Fetches of the list that ran to their end. A refresh that pi supersedes (registering the
  // provider below starts one) reports neither an error nor an abort, only the list as it was.
  let fetched = 0;

  pi.on('session_start', (_event, ctx) => {
    const own = ctx.modelRegistry.getProvider(LLAMA_CPP);
    if (!own) return;
    const key = storedKey(storedKeyEnv(LLAMA_CPP));
    const auth = own.auth.apiKey;
    const refresh = own.refreshModels;
    // pi's provider takes a key only as its stored credential (auth.json, a file) or LLAMA_API_KEY
    // (inherited by every tool), and `registerProvider` with `apiKey` would replace the provider.
    const credential = key ? { type: 'api_key' as const, key } : null;
    pi.registerProvider({
      ...own,
      stream: (model, context, options) => own.stream(model, context, sayingOff(options)),
      streamSimple: (model, context, options) => own.streamSimple(model, context, sayingOff(options)),
      ...(credential && auth && { auth: { apiKey: { ...auth, resolve: (input) => auth.resolve({ ...input, credential }) } } }),
      ...(refresh && {
        refreshModels: async (context) => {
          await refresh(credential ? { ...context, credential } : context);
          if (context.allowNetwork && !context.signal.aborted) fetched++;
        },
      }),
    });
  });

  pi.registerCommand(LLAMA_MODELS_COMMAND, {
    description: 'Fetch the llama.cpp model list',
    handler: async (args, ctx) => {
      const [nonce, load] = args.trim().split(' ');
      if (!nonce || !NONCE.test(nonce)) return;
      let reply: LlamaModelsReply;
      try {
        if (load) await loadModel(String(decodeArg(load)));
        const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
        const before = fetched;
        for (let attempt = 0; attempt < FETCH_ATTEMPTS && fetched === before; attempt++) {
          const result = await ctx.modelRegistry.refresh({ providers: [LLAMA_CPP], allowNetwork: true, signal });
          const error = result.errors.get(LLAMA_CPP);
          if (error) throw error;
          if (result.aborted) throw new Error('the server did not answer in time');
        }
        if (fetched === before) throw new Error('pi did not fetch the model list');
        reply = { ok: true, models: ctx.modelRegistry.getAll().filter((model) => model.provider === LLAMA_CPP) };
      } catch (error) {
        reply = { ok: false, code: 'fetch', message: errorMessage(error) };
      }
      ctx.ui.notify(replyMessage(nonce, reply));
    },
  });
}

/** As pi's `/llama` loads a model: asks the router, then waits until it runs. Loaded already is done. */
async function loadModel(id: string): Promise<void> {
  const address = process.env[LLAMA_URL_ENV];
  if (!address) throw new Error('no llama.cpp address');
  const key = storedKey(storedKeyEnv(LLAMA_CPP));
  const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
  const signal = AbortSignal.timeout(LLAMA_LOAD_TIMEOUT_MS);
  const ask = async (path: string, body?: unknown): Promise<unknown> => {
    const init = body === undefined ? { headers, signal } : { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body), signal };
    const response = await fetch(`${address}${path}`, init);
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
    return response.json();
  };
  const status = async (): Promise<Record<string, unknown> | undefined> => {
    const list = await ask('/models');
    const entry = isRecord(list) && Array.isArray(list['data']) ? (list['data'] as unknown[]).find((m) => isRecord(m) && m['id'] === id) : undefined;
    return isRecord(entry) && isRecord(entry['status']) ? entry['status'] : undefined;
  };
  const running = (s: Record<string, unknown> | undefined) => s?.['value'] === 'loaded' || s?.['value'] === 'sleeping';
  const first = await status();
  if (!first) throw new Error(`${id} is not on the server`);
  if (running(first)) return;
  await ask('/models/load', { model: id });
  for (let wait = 250; ; wait = Math.min(wait * 2, 2_000)) {
    await sleep(wait, undefined, { signal });
    const current = await status();
    if (running(current)) return;
    if (current?.['failed'] === true) throw new Error(`${id} did not load${typeof current['exit_code'] === 'number' ? ` (exit code ${current['exit_code']})` : ''}`);
  }
}

function storedAddress(): string | undefined {
  const entry = readAddedFile()[LLAMA_CPP];
  return isRecord(entry) && typeof entry['baseUrl'] === 'string' ? entry['baseUrl'] : undefined;
}
