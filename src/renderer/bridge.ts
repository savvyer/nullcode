/**
 * `call` never rejects: a rejected IPC call (unknown name, a dead main process) becomes an
 * `internal` failure like any other `Result`.
 */
import type { CallArg, CallName, CallResult, EventMap, EventName } from '../shared/api.ts';
import { errorMessage, type Result } from '../shared/errors.ts';

export async function call<K extends CallName>(name: K, ...arg: CallArg<K> extends undefined ? [] : [CallArg<K>]): Promise<Result<CallResult<K>>> {
  try {
    return await (window.nullcode.call as (n: K, a?: unknown) => Promise<Result<CallResult<K>>>)(name, arg[0]);
  } catch (error) {
    return { ok: false, error: { code: 'internal', message: errorMessage(error) } };
  }
}

export function onEvent<K extends EventName>(name: K, listener: (payload: EventMap[K]) => void): () => void {
  return window.nullcode.on(name, listener);
}
