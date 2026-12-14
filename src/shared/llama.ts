/** llama.cpp is pi's built-in provider (`builtin:llama.cpp`); this is what nullcode agrees on with pi-package/extensions/llama.ts. */

/** The server's address for a pi process that only lists models; sessions read `ADDED_PROVIDERS_FILE`. */
export const LLAMA_URL_ENV = 'NULLCODE_LLAMA_URL';
/** Extension command (src/shared/extension-rpc.ts) replying with `LlamaModelsReply`. */
export const LLAMA_MODELS_COMMAND = 'nc-llama-models';

export type LlamaModelsReply = { ok: true; models: unknown[] } | { ok: false; error: string };
