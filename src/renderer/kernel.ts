import { Emitter } from '../shared/emitter.ts';
import { L } from './i18n.ts';

/** Services by name (declaration-merged in src/renderer/types.ts). */
export interface ServiceMap {}
/** Registries by name with the type of their entries (declaration-merged). */
export interface RegistryMap {}
/** Kernel events by name with their payloads (declaration-merged). */
export interface KernelEventMap {}

export type ServiceName = keyof ServiceMap & string;
export type RegistryName = keyof RegistryMap & string;

/** Filled by the features at startup, before the first render, so readers need no reactivity. */
export class Registry<V> {
  readonly #map = new Map<string, V>();

  register(key: string, value: V): void {
    if (this.#map.has(key)) throw new Error(L(`«${key}» уже зарегистрирован`, `"${key}" is already registered`));
    this.#map.set(key, value);
  }

  get(key: string): V | undefined {
    return this.#map.get(key);
  }

  list(): Array<[string, V]> {
    return [...this.#map.entries()];
  }
}

export class Context {
  readonly #services = new Registry<unknown>();
  readonly #registries = new Map<string, Registry<unknown>>();
  readonly #events = new Emitter<KernelEventMap>();

  provide<K extends ServiceName>(name: K, impl: ServiceMap[K]): void {
    this.#services.register(name, impl);
  }

  need<K extends ServiceName>(name: K): ServiceMap[K] {
    const s = this.#services.get(name) as ServiceMap[K] | undefined;
    if (s === undefined) throw new Error(L(`нет сервиса «${name}»`, `missing service "${name}"`));
    return s;
  }

  /** Created on first use, so a feature may add to a registry before the one that reads it loads. */
  registry<R extends RegistryName>(name: R): Registry<RegistryMap[R]> {
    let r = this.#registries.get(name);
    if (!r) this.#registries.set(name, (r = new Registry()));
    return r as Registry<RegistryMap[R]>;
  }

  register<R extends RegistryName>(name: R, key: string, value: RegistryMap[R]): void {
    this.registry(name).register(key, value);
  }

  on<K extends keyof KernelEventMap>(event: K, fn: (payload: KernelEventMap[K]) => void): () => void {
    return this.#events.on(event, fn);
  }

  emit<K extends keyof KernelEventMap>(event: K, payload: KernelEventMap[K]): void {
    this.#events.emit(event, payload);
  }
}

/** Registers its services, registry entries and listeners once, at startup. */
export type Feature = (ctx: Context) => void;
