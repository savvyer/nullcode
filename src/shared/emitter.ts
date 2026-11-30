/**
 * Listeners run synchronously in registration order over a snapshot of the listener set; a
 * throwing listener is reported and does not stop the others.
 */
export class Emitter<Events extends { [K in keyof Events]: unknown }> {
  #listeners = new Map<keyof Events, Set<(payload: never) => void>>();

  on<K extends keyof Events>(name: K, listener: (payload: Events[K]) => void): () => void {
    let set = this.#listeners.get(name);
    if (!set) this.#listeners.set(name, (set = new Set()));
    set.add(listener as (payload: never) => void);
    return () => set.delete(listener as (payload: never) => void);
  }

  waitFor<K extends keyof Events>(name: K, accept: (payload: Events[K]) => boolean = () => true, timeoutMs?: number): Promise<Events[K]> {
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === undefined ? undefined : setTimeout(() => { off(); reject(new Error(`no ${String(name)} within ${timeoutMs} ms`)); }, timeoutMs);
      const off = this.on(name, (payload) => {
        if (!accept(payload)) return;
        clearTimeout(timer);
        off();
        resolve(payload);
      });
    });
  }

  emit<K extends keyof Events>(name: K, payload: Events[K]): void {
    const set = this.#listeners.get(name);
    if (!set) return;
    for (const listener of [...set]) {
      try {
        (listener as (payload: Events[K]) => void)(payload);
      } catch (error) {
        console.error(`nullcode: listener of ${String(name)} failed`, error);
      }
    }
  }
}
