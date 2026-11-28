/**
 * The kernel, the only renderer code that is not a feature.
 *
 * - `createRegistry`: a keyed signal map; `register` returns its own undo.
 * - `Context`: services (a registry), events, and waterfall hooks. Their names and payloads are
 *   typed by `ServiceMap`, `KernelEventMap` and `HookMap`, which src/renderer/types.ts extends
 *   through declaration merging.
 * - `createHost`: loads feature definitions in order through a scoped context that records every
 *   registration, and unloads a feature (in reverse order) when it or one of its dependencies is
 *   switched off. Toggles persist in localStorage.
 */
import { batch, signal, type Signal } from '@preact/signals';
import { Emitter } from '../shared/emitter.ts';
import { errorMessage } from '../shared/errors.ts';
import { L, tx, type Tx } from './i18n.ts';
import { store } from './store.ts';

/** Services by name (declaration-merged in src/renderer/types.ts). */
export interface ServiceMap {}
/** Kernel events by name with their payloads (declaration-merged). */
export interface KernelEventMap {}
/** Waterfall hooks by name: the value passed down the chain and the result (declaration-merged). */
export interface HookMap {}

/** A service name. */
export type ServiceName = keyof ServiceMap & string;
/** Names of the services that are registries. */
export type RegistryName = { [K in ServiceName]: ServiceMap[K] extends Registry<unknown> ? K : never }[ServiceName];
/** Entry type of a registry service. */
export type RegistryValue<R extends RegistryName> = ServiceMap[R] extends Registry<infer V> ? V : never;
type HookValue<K extends keyof HookMap> = HookMap[K] extends { value: infer V } ? V : never;
type HookResult<K extends keyof HookMap> = HookMap[K] extends { result: infer R } ? R : never;

/** A keyed signal map whose entries are added and removed by features. */
export interface Registry<V> {
  entries: Signal<Map<string, V>>;
  /**
   * Adds an entry.
   * @param key Unique key.
   * @param value Entry.
   * @returns Undo: removes this entry (no-op if it was replaced).
   */
  register(key: string, value: V): () => void;
  get(key: string): V | undefined;
  list(): Array<[string, V]>;
}

/**
 * Creates a registry.
 * @returns An empty registry.
 */
export function createRegistry<V>(): Registry<V> {
  const map = signal(new Map<string, V>());
  return {
    entries: map,
    register(key, value) {
      if (map.value.has(key)) throw new Error(L(`«${key}» уже зарегистрирован`, `"${key}" is already registered`));
      const next = new Map(map.value);
      next.set(key, value);
      map.value = next;
      return () => {
        if (map.value.get(key) !== value) return;
        const n = new Map(map.value);
        n.delete(key);
        map.value = n;
      };
    },
    get: (key) => map.value.get(key),
    list: () => [...map.value.entries()],
  };
}

type HookFn = (value: never, next: (value: never) => unknown) => unknown;

/** Services, events and waterfall hooks shared by all features. */
export class Context {
  readonly services = createRegistry<unknown>();
  readonly #events = new Emitter<KernelEventMap>();
  readonly #hooks = new Map<string, Array<{ fn: HookFn; order: number }>>();

  /** Registers a service; returns its undo. */
  provide<K extends ServiceName>(name: K, impl: ServiceMap[K]): () => void {
    return this.services.register(name, impl);
  }

  get<K extends ServiceName>(name: K): ServiceMap[K] | undefined {
    return this.services.get(name) as ServiceMap[K] | undefined;
  }

  /** A service that must exist; throws otherwise. */
  need<K extends ServiceName>(name: K): ServiceMap[K] {
    const s = this.get(name);
    if (s === undefined) throw new Error(L(`нет сервиса «${name}»`, `missing service "${name}"`));
    return s;
  }

  /** Subscribes to an event; returns the unsubscribe. */
  on<K extends keyof KernelEventMap>(event: K, fn: (payload: KernelEventMap[K]) => void): () => void {
    return this.#events.on(event, fn);
  }

  emit<K extends keyof KernelEventMap>(event: K, payload: KernelEventMap[K]): void {
    this.#events.emit(event, payload);
  }

  /**
   * Adds a waterfall hook: `fn(value, next)` must call `next(value)` to delegate; returning
   * without it short-circuits the chain.
   * @returns Undo.
   */
  hook<K extends keyof HookMap & string>(name: K, fn: (value: HookValue<K>, next: (value: HookValue<K>) => HookResult<K>) => HookResult<K>, order = 0): () => void {
    const entry = { fn: fn as unknown as HookFn, order };
    this.#hooks.set(name, [...(this.#hooks.get(name) ?? []), entry].sort((a, b) => a.order - b.order));
    return () => this.#hooks.set(name, (this.#hooks.get(name) ?? []).filter((x) => x !== entry));
  }

  /** Runs the hooks of `name` in order, ending in `last`. */
  waterfall<K extends keyof HookMap & string>(name: K, input: HookValue<K>, last: (value: HookValue<K>) => HookResult<K>): HookResult<K> {
    type V = HookValue<K>;
    type R = HookResult<K>;
    const chain = (this.#hooks.get(name) ?? []) as unknown as Array<{ fn: (v: V, n: (v: V) => R) => R }>;
    const run = (i: number, v: V): R => (i < chain.length ? chain[i]!.fn(v, (nv) => run(i + 1, nv)) : last(v));
    return run(0, input);
  }
}

/** A registration label `[registry or kind, key]`, shown in the feature manager. */
export type RegLabel = [string, string];

/** What a feature's `apply` receives: the context, with every registration recorded for unloading. */
export interface FeatureContext {
  provide<K extends ServiceName>(name: K, impl: ServiceMap[K]): () => void;
  register<R extends RegistryName>(registry: R, key: string, value: RegistryValue<R>): () => void;
  hook: Context['hook'];
  on: Context['on'];
  /** Runs `fn` now; its returned cleanup runs on unload. */
  effect(fn: () => (() => void) | void): void;
  get: Context['get'];
  need: Context['need'];
  emit: Context['emit'];
  waterfall: Context['waterfall'];
}

/** A feature definition. */
export interface FeatureDef {
  id: string;
  name: Tx;
  group: Tx;
  desc: Tx;
  /** Features that must be loaded first (declared earlier). */
  deps?: string[];
  /** Always on; cannot be switched off. */
  required?: boolean;
  /** False: off until the user enables it (default on). */
  defaultOn?: boolean;
  apply(ctx: FeatureContext): void;
}

/** Load state of one feature. */
export type FeatureState =
  | { status: 'on'; regs: RegLabel[] }
  | { status: 'off' }
  | { status: 'blocked'; missing: string[] }
  | { status: 'error'; error: string };

function scoped(root: Context, record: (label: RegLabel | null, dispose: () => void) => () => void): FeatureContext {
  return {
    provide: (n, impl) => record(['service', n], root.provide(n, impl)),
    register: (reg, key, value) => record([reg, key], (root.need(reg) as Registry<unknown>).register(key, value)),
    hook: (n, fn, o) => record(['hook', n], root.hook(n, fn, o)),
    on: (ev, fn) => record(['on', ev], root.on(ev, fn)),
    effect: (fn) => {
      const cleanup = fn();
      if (cleanup) record(null, cleanup);
    },
    get: (n) => root.get(n),
    need: (n) => root.need(n),
    emit: (ev, p) => root.emit(ev, p),
    waterfall: (n, input, last) => root.waterfall(n, input, last),
  };
}

/** The running feature host. */
export interface Host {
  defs: FeatureDef[];
  state: Signal<Record<string, FeatureState>>;
  enabled: Signal<Record<string, boolean>>;
  toggle(id: string): void;
  reset(): void;
  start(): void;
  name(id: string): string;
}

/**
 * Creates the feature host.
 * @param root Shared context.
 * @param defs Features in load order (dependencies first).
 * @param storeKey localStorage key of the toggles.
 * @returns The host; call `start()` to load.
 */
export function createHost(root: Context, defs: FeatureDef[], storeKey: string): Host {
  const byId = new Map<string, FeatureDef>();
  for (const d of defs) {
    if (byId.has(d.id)) throw new Error(`feature ${d.id} declared twice`);
    for (const dep of d.deps ?? []) if (!byId.has(dep)) throw new Error(`${d.id}: dependency ${dep} must be declared earlier`);
    byId.set(d.id, d);
  }
  const defaults = () => Object.fromEntries(defs.map((d) => [d.id, d.defaultOn !== false]));
  const enabled = signal<Record<string, boolean>>({ ...defaults(), ...store.get<Record<string, boolean>>(storeKey, {}) });
  const loaded = new Map<string, { disposers: Array<() => void>; regs: RegLabel[] }>();
  const state = signal<Record<string, FeatureState>>({});
  const wanted = (d: FeatureDef) => !!d.required || !!enabled.value[d.id];
  const effective = (id: string): boolean => {
    const d = byId.get(id);
    return !!d && wanted(d) && (d.deps ?? []).every(effective);
  };
  const unwind = (rec: { disposers: Array<() => void> }) => {
    for (const f of rec.disposers.reverse()) {
      try {
        f();
      } catch (error) {
        console.error('nullcode: feature unload failed', error);
      }
    }
  };
  function load(d: FeatureDef): FeatureState {
    const rec = { disposers: [] as Array<() => void>, regs: [] as RegLabel[] };
    const ctx = scoped(root, (label, dispose) => {
      rec.disposers.push(dispose);
      if (label) rec.regs.push(label);
      return dispose;
    });
    try {
      d.apply(ctx);
      loaded.set(d.id, rec);
      return { status: 'on', regs: rec.regs };
    } catch (error) {
      unwind(rec);
      console.error(`nullcode: feature ${d.id} failed`, error);
      return { status: 'error', error: errorMessage(error) };
    }
  }
  function reconcile() {
    batch(() => {
      for (const d of [...defs].reverse()) {
        const rec = loaded.get(d.id);
        if (rec && !effective(d.id)) {
          unwind(rec);
          loaded.delete(d.id);
        }
      }
      const st: Record<string, FeatureState> = {};
      for (const d of defs) {
        const rec = loaded.get(d.id);
        if (effective(d.id)) st[d.id] = rec ? { status: 'on', regs: rec.regs } : load(d);
        else st[d.id] = wanted(d) ? { status: 'blocked', missing: (d.deps ?? []).filter((x) => !effective(x)) } : { status: 'off' };
      }
      state.value = st;
    });
  }
  return {
    defs,
    state,
    enabled,
    toggle(id) {
      const d = byId.get(id);
      if (!d || d.required) return;
      enabled.value = { ...enabled.value, [id]: !enabled.value[id] };
      store.set(storeKey, enabled.value);
      reconcile();
    },
    reset() {
      enabled.value = defaults();
      store.set(storeKey, enabled.value);
      reconcile();
    },
    start: reconcile,
    name: (id) => tx(byId.get(id)?.name) || id,
  };
}
