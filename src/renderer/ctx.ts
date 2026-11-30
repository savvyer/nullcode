/** Features get a scoped context in `apply`; components read registries and services from here at render time. */
import { Context, type Registry, type RegistryName, type RegistryValue, type ServiceMap, type ServiceName } from './kernel.ts';
import type { SessionView } from './types.ts';

export const CTX = new Context();

export const reg = <R extends RegistryName>(name: R): Registry<RegistryValue<R>> | undefined => CTX.get(name) as Registry<RegistryValue<R>> | undefined;

export function sorted<V extends { order?: number }>(r: Registry<V> | undefined): Array<[string, V]> {
  return (r ? r.list() : []).sort((a, b) => (a[1].order ?? 50) - (b[1].order ?? 50));
}

export const svc = <K extends ServiceName>(name: K): ServiceMap[K] | undefined => CTX.get(name);

/**
 * A per-view state slot owned by the feature that creates it (inside `apply`, so unloading the
 * feature drops the slot with it).
 */
export function viewState<T>(init: (view: SessionView) => T): (view: SessionView) => T {
  const values = new WeakMap<SessionView, T>();
  return (view) => {
    let value = values.get(view);
    if (value === undefined) values.set(view, (value = init(view)));
    return value;
  };
}
