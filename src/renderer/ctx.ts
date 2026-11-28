/**
 * The app's single kernel context and lookup helpers for components (plugins get a scoped
 * context in `apply`; components read registries and services from here at render time), and
 * `viewState`, the per-view state store of feature plugins.
 */
import { Context, type Registry, type RegistryName, type RegistryValue, type ServiceMap, type ServiceName } from './kernel.ts';
import type { SessionView } from './types.ts';

/** The kernel context of the running app. */
export const CTX = new Context();

/**
 * A registry, if its plugin is loaded.
 * @param name Registry name (`ui.items`, `ui.panels`, ...).
 * @returns The registry or undefined.
 */
export const reg = <R extends RegistryName>(name: R): Registry<RegistryValue<R>> | undefined => CTX.get(name) as Registry<RegistryValue<R>> | undefined;

/**
 * Entries of a registry sorted by their `order` (default 50).
 * @param r A registry or undefined.
 * @returns `[key, value]` pairs.
 */
export function sorted<V extends { order?: number }>(r: Registry<V> | undefined): Array<[string, V]> {
  return (r ? r.list() : []).sort((a, b) => (a[1].order ?? 50) - (b[1].order ?? 50));
}

/**
 * A service, if its plugin is loaded.
 * @param name Service name.
 * @returns The service or undefined.
 */
export const svc = <K extends ServiceName>(name: K): ServiceMap[K] | undefined => CTX.get(name);

/**
 * A per-view state slot owned by the plugin that creates it (inside `apply`, so unloading the
 * plugin drops the slot with it). The value is created on first access.
 * @param init Creates the value of one view.
 * @returns The accessor.
 */
export function viewState<T>(init: (view: SessionView) => T): (view: SessionView) => T {
  const values = new WeakMap<SessionView, T>();
  return (view) => {
    let value = values.get(view);
    if (value === undefined) values.set(view, (value = init(view)));
    return value;
  };
}
