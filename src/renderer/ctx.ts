/** The one context: features fill it at startup (src/renderer/features/index.ts); components read registries and services from it at render time. */
import { Context, type Registry, type RegistryMap, type RegistryName, type ServiceMap, type ServiceName } from './kernel.ts';
import type { SessionView } from './types.ts';

export const CTX = new Context();

export const reg = <R extends RegistryName>(name: R): Registry<RegistryMap[R]> => CTX.registry(name);

export function sorted<V extends { order?: number }>(r: Registry<V>): Array<[string, V]> {
  return r.list().sort((a, b) => (a[1].order ?? 50) - (b[1].order ?? 50));
}

export const svc = <K extends ServiceName>(name: K): ServiceMap[K] => CTX.need(name);

/** A per-view state slot, created by the feature that owns it. */
export function viewState<T>(init: (view: SessionView) => T): (view: SessionView) => T {
  const values = new WeakMap<SessionView, T>();
  return (view) => {
    let value = values.get(view);
    if (value === undefined) values.set(view, (value = init(view)));
    return value;
  };
}
