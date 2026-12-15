/** llama.cpp is pi's built-in provider (`builtin:llama.cpp`); this is what nullcode agrees on with pi-package/extensions/llama.ts. */

/** pi's llama.cpp provider reads its server and key from these. */
export const LLAMA_URL_ENV = 'LLAMA_BASE_URL';
export const LLAMA_KEY_ENV = 'LLAMA_API_KEY';
/** Extension command (src/shared/extension-rpc.ts) replying with `LlamaModelsReply`; with a model id (`encodeArg`) it loads that model first. */
export const LLAMA_MODELS_COMMAND = 'nc-llama-models';
/** A large model from a slow disk loads for minutes. */
export const LLAMA_LOAD_TIMEOUT_MS = 10 * 60_000;

export type LlamaModelsReply = { ok: true; models: unknown[] } | { ok: false; code: 'fetch'; message: string };
