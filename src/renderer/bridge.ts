/**
 * Typed access to `window.nullcode` (src/preload). `call` never rejects: a rejected IPC call
 * (unknown name, a dead main process) becomes an `internal` failure like any other `Result`.
 */
import type { CallArg, CallName, CallResult, EventMap, EventName } from '../shared/api.ts';
import { errorMessage, type Result } from '../shared/errors.ts';

/**
 * Calls the main process.
 * @param name Call name.
 * @param arg Its argument.
 * @returns The typed result.
 */
export async function call<K extends CallName>(name: K, ...arg: CallArg<K> extends undefined ? [] : [CallArg<K>]): Promise<Result<CallResult<K>>> {
  try {
    return await (window.nullcode.call as (n: K, a?: unknown) => Promise<Result<CallResult<K>>>)(name, arg[0]);
  } catch (error) {
    return { ok: false, error: { code: 'internal', message: errorMessage(error) } };
  }
}

/**
 * Subscribes to a main-process event.
 * @param name Event name.
 * @param listener Receives the payload.
 * @returns Unsubscribe function.
 */
export function onEvent<K extends EventName>(name: K, listener: (payload: EventMap[K]) => void): () => void {
  return window.nullcode.on(name, listener);
}
