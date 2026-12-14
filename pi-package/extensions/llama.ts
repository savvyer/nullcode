/**
 * What pi's built-in llama.cpp provider needs inside nullcode. The models, their context and
 * thinking levels and the requests are all pi's; this only hands it the server's address and key,
 * and makes it fetch its list, which pi never does in RPC mode by itself.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { addedKeyEnv, ADDED_PROVIDERS_FILE, LLAMA_CPP } from '../../src/shared/api.ts';
import { errorMessage } from '../../src/shared/errors.ts';
import { NONCE, replyMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';
import { LLAMA_MODELS_COMMAND, LLAMA_URL_ENV, type LlamaModelsReply } from '../../src/shared/llama.ts';
import { storedKey } from './runtime-env.ts';

const FETCH_TIMEOUT_MS = 10_000;

export default function llama(pi: ExtensionAPI): void {
  // pi's own variables, and only ours: an inherited one never connects a server or reaches tools.
  const address = process.env[LLAMA_URL_ENV] ?? storedAddress();
  if (address) process.env['LLAMA_BASE_URL'] = address;
  else delete process.env['LLAMA_BASE_URL'];
  delete process.env['LLAMA_API_KEY'];

  pi.on('session_start', (_event, ctx) => {
    const key = storedKey(addedKeyEnv(LLAMA_CPP));
    const own = ctx.modelRegistry.getProvider(LLAMA_CPP);
    const auth = own?.auth.apiKey;
    const refresh = own?.refreshModels;
    if (!key || !own || !auth || !refresh) return;
    // pi's provider takes a key only as its stored credential (auth.json, a file) or LLAMA_API_KEY
    // (inherited by every tool), and `registerProvider` with `apiKey` would replace the provider.
    const credential = { type: 'api_key' as const, key };
    pi.registerProvider({
      ...own,
      auth: { apiKey: { ...auth, resolve: (input) => auth.resolve({ ...input, credential }) } },
      refreshModels: (context) => refresh({ ...context, credential }),
    });
  });

  pi.registerCommand(LLAMA_MODELS_COMMAND, {
    description: 'Fetch the llama.cpp model list',
    handler: async (args, ctx) => {
      const [nonce] = args.trim().split(' ');
      if (!nonce || !NONCE.test(nonce)) return;
      let reply: LlamaModelsReply;
      try {
        const result = await ctx.modelRegistry.refresh({ providers: [LLAMA_CPP], allowNetwork: true, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        const error = result.errors.get(LLAMA_CPP);
        if (error) throw error;
        if (result.aborted) throw new Error('the server did not answer in time');
        reply = { ok: true, models: ctx.modelRegistry.getAll().filter((model) => model.provider === LLAMA_CPP) };
      } catch (error) {
        reply = { ok: false, error: errorMessage(error) };
      }
      ctx.ui.notify(replyMessage(nonce, reply));
    },
  });
}

function storedAddress(): string | undefined {
  const dir = process.env['PI_CODING_AGENT_DIR'];
  if (!dir) return undefined;
  try {
    const file: unknown = JSON.parse(readFileSync(path.join(dir, ADDED_PROVIDERS_FILE), 'utf8'));
    const entry = isRecord(file) ? file[LLAMA_CPP] : undefined;
    return isRecord(entry) && typeof entry['baseUrl'] === 'string' ? entry['baseUrl'] : undefined;
  } catch {
    return undefined;
  }
}
