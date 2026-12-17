/**
 * Reports what is known about a model request while its answer is awaited, for any provider:
 * - its size, by pi's own estimate (`getContextUsage`), when it goes out;
 * - how much of it the server has read, when the server says so. Of the providers pi has only
 *   llama.cpp does, and only when the request asks with `return_progress`. A llama.cpp server
 *   added as an OpenAI-compatible provider is recognized by its answers, since a strict API may
 *   reject the unknown field.
 *
 * That the server has begun to read is pi's `message_start`: pi sends it once the response opens.
 */
import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { isProgress, PROGRESS_CHANNEL, type PromptProgress } from '../../src/shared/activity.ts';
import { LLAMA_CPP } from '../../src/shared/api.ts';
import { eventMessage } from '../../src/shared/extension-rpc.ts';
import { isRecord } from '../../src/shared/guards.ts';

/** llama.cpp signs its chunks with its build: `b12970-2d4f84836`. */
const LLAMA_BUILD = /^b\d+-[0-9a-f]{7,}$/;

export function createProgress(report: (progress: PromptProgress, ctx: ExtensionContext) => void): ExtensionFactory {
  return (pi: ExtensionAPI) => {
    const llama = new Set([LLAMA_CPP]);
    pi.on('before_provider_request', (event, ctx) => {
      const total = ctx.getContextUsage()?.tokens;
      if (total) report({ total }, ctx);
      const { payload } = event;
      return ctx.model && llama.has(ctx.model.provider) && isRecord(payload) && payload['stream'] === true ? { ...payload, return_progress: true } : undefined;
    });
    pi.on('provider_stream_event', (event, ctx) => {
      const chunk = event.data;
      if (!isRecord(chunk)) return;
      if (typeof chunk['system_fingerprint'] === 'string' && LLAMA_BUILD.test(chunk['system_fingerprint'])) llama.add(event.provider);
      const read = chunk['prompt_progress'];
      if (isProgress(read)) report({ total: read.total, cache: read.cache ?? 0, processed: read.processed ?? 0 }, ctx);
    });
  };
}

/** The session's own requests; a subagent's go into its snapshot (subagents.ts). */
export default createProgress((progress, ctx) => ctx.ui.notify(eventMessage(PROGRESS_CHANNEL, progress), 'info'));
