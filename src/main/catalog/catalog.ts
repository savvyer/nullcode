/**
 * OpenCode Go's list is fetched only with its key: at app start, when the key is added and on
 * demand (no polling). It is cached in userData and mapped to pi's `<agent dir>/models.json`;
 * offline it falls back to the cache, then to pi's bundled list. Every other provider in
 * `PROVIDERS` uses pi's bundled list as is (pi-ai `providers/data/<id>.json`, no network).
 *
 * Added providers (llama.cpp, OpenAI-compatible) are kept with their last fetched lists in
 * `addedFile` and written for pi to `<agent dir>/ADDED_PROVIDERS_FILE` (added.ts); their lists are
 * fetched with OpenCode Go's and when one is saved, llama.cpp's by pi itself (llama.ts).
 *
 * pi reads both files when a runtime is created, so a change emits `modelsJsonChanged` and the
 * session service restarts pi processes.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ADDED_PROVIDERS_FILE, COMPATIBLE_ID, LLAMA_CPP, MAX_COMPATIBLE_PROVIDERS, OPENCODE_GO, parseModelRef, PROVIDERS, type CatalogState, type CompatibleInput, type CompatibleSettings, type FetchStatus, type LlamaInput, type ModelInfo } from '../../shared/api.ts';
import { AppFailure, errorMessage, type AppError } from '../../shared/errors.ts';
import { Emitter } from '../../shared/emitter.ts';
import { isRecord, readJson, writeFileAtomic } from '../fs-util.ts';
import { fetchJson, type FetchLike } from '../http.ts';
import { addedConfigs, addedModelInfos, cleanCompatible, cleanLlama, cleanSettings, type ListedModel, llamaModels, modelInfos, parseCompatibleList, skippedModels, storedList } from './added.ts';
import { buildCatalog, parseBuiltins, toModelInfo, type ModelsJson, type OpenCodeModel, type PiModelEntry } from './map.ts';

/** Public model list endpoint (no key, no credentials). */
export const CATALOG_URL = 'https://opencode.ai/inference/go/v1/models';
const MAX_BODY_BYTES = 8 * 1024 * 1024;

interface CacheFile {
  version: 1;
  fetchedAt: string;
  /** Raw chat entries as fetched (mapping runs again on load, so mapping fixes apply to old caches). */
  list: OpenCodeModel[];
}

export interface CatalogOptions {
  cacheFile: string;
  modelsJsonFile: string;
  /** pi-ai's `providers/data/` folder (one `<provider>.json` per provider), or null when not found. */
  builtinsDir: string | null;
  fetch: FetchLike;
  url?: string;
  timeoutMs?: number;
  /** See `MapOptions.allowLoopbackHttp` (e2e mode only). */
  allowLoopbackHttp?: boolean;
  /** Added providers and their last fetched lists (`<userData>/providers.json`). */
  addedFile: string;
  /** Whether OpenCode Go has a key; without one its list is not asked for. */
  goKey?: () => boolean;
  /** An added provider's key, for its model list request. */
  keyOf?: (provider: string) => Promise<string | null>;
  /** pi's llama.cpp models at an address (llama.ts). */
  listLlama?: (address: string, key: string | null, load?: string) => Promise<unknown[]>;
}

interface StoredLlama extends LlamaInput, FetchStatus { listed: PiModelEntry[] }
interface StoredCompatible extends CompatibleInput, FetchStatus { id: string; settings: CompatibleSettings; listed: ListedModel[]; skipped?: number }
interface AddedFile { version: 1; llama: StoredLlama | null; compatible: StoredCompatible[] }


export interface CatalogEvents {
  /** The list or its fetch error changed (forwarded to the renderer). */
  updated: CatalogState;
  /** A refresh rewrote models.json; running pi processes still use the old one. */
  modelsJsonChanged: Record<string, never>;
}

export class ModelCatalog extends Emitter<CatalogEvents> {
  readonly #options: CatalogOptions;
  #llamaFetch: Promise<CatalogState> | null = null;
  #llamaAgain: Promise<CatalogState> | null = null;
  /** `signature` of the llama.cpp list last written. */
  #llamaList = signature([]);
  /** pi's bundled models by provider, then id. */
  #builtins = new Map<string, Map<string, PiModelEntry>>();
  /** Picker entries of every provider but OpenCode Go (whose list comes from OpenCode), in `PROVIDERS` order. */
  #others: ModelInfo[] = [];
  /** OpenCode Go's picker entries and models.json, and where its list came from. */
  #go: { models: ModelInfo[]; json: ModelsJson; source: CatalogState['source']; fetchedAt: string | null; error: AppError | null } = {
    models: [], json: { providers: { [OPENCODE_GO]: { modelOverrides: {}, models: [] } } }, source: 'builtin', fetchedAt: null, error: null,
  };
  #llama: StoredLlama | null = null;
  #compatible: StoredCompatible[] = [];
  #state: CatalogState = { models: [], source: 'builtin', fetchedAt: null, error: null, llama: null, compatible: [] };
  #inflight: Promise<{ state: CatalogState; changed: boolean }> | null = null;

  constructor(options: CatalogOptions) {
    super();
    this.#options = options;
  }

  get state(): CatalogState {
    return this.#state;
  }

  /** @returns The model (also one pi bundles but the fetched list lacks), or undefined. */
  find(ref: string): ModelInfo | undefined {
    const listed = this.#state.models.find((m) => m.ref === ref);
    if (listed) return listed;
    const { provider, id } = parseModelRef(ref);
    const builtin = this.#builtins.get(provider)?.get(id);
    return builtin ? toModelInfo(builtin, null, provider) : undefined;
  }

  /**
   * Loads pi's built-ins, the cache and the added providers, and writes pi's files from them (no network).
   * @returns Whether a file pi reads changed.
   */
  async init(): Promise<boolean> {
    const dir = this.#options.builtinsDir;
    if (dir) {
      this.#builtins = new Map(await Promise.all(PROVIDERS.map(async (p) => [p.id, await readBuiltins(dir, p.id)] as const)));
      this.#others = PROVIDERS.filter((p) => p.id !== OPENCODE_GO).flatMap((p) => [...(this.#builtins.get(p.id)?.values() ?? [])].map((m) => toModelInfo(m, null, p.id)));
    }
    await this.#loadAdded();
    const cache = await readJson(this.#options.cacheFile);
    if (isRecord(cache) && cache['version'] === 1 && Array.isArray(cache['list']) && typeof cache['fetchedAt'] === 'string') {
      this.#applyGo((cache as unknown as CacheFile).list, 'cache', cache['fetchedAt']);
    } else {
      const go = [...(this.#builtins.get(OPENCODE_GO)?.values() ?? [])].map((m) => toModelInfo(m, null, OPENCODE_GO));
      this.#go = { ...this.#go, models: go };
    }
    return this.#write();
  }

  /**
   * Fetches OpenCode Go's list and every added provider's; a failed fetch keeps that provider's
   * list and records the error. Concurrent calls share one round.
   * @returns The new state and whether a file pi reads changed.
   */
  refresh(): Promise<{ state: CatalogState; changed: boolean }> {
    this.#inflight ??= this.#refresh().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  /** Fetches one list again: OpenCode Go's or an OpenAI-compatible provider's. */
  async refreshProvider(id: string): Promise<CatalogState> {
    // A round in progress would write its older answer over this one.
    await this.#inflight?.catch(() => undefined);
    if (id === OPENCODE_GO) await this.#refreshGo();
    else {
      const stored = this.#compatible.find((p) => p.id === id);
      if (!stored) throw new AppFailure('not-found', `unknown provider ${id}`);
      await this.#fetchList(stored);
    }
    return this.#commit();
  }

  /** Fetches OpenCode Go's list if its key came after the last round, and drops the list's error if the key is gone. */
  async keysChanged(): Promise<void> {
    // A round that started before the key skipped the list, and `refresh` would only join it.
    await this.#inflight?.catch(() => undefined);
    if (this.#options.goKey?.() === false) {
      if (!this.#go.error) return;
      this.#go.error = null;
      await this.#publish();
    } else if (this.#go.source !== 'live') await this.refresh();
  }

  async #refresh(): Promise<{ state: CatalogState; changed: boolean }> {
    await Promise.all([this.#refreshGo(), ...this.#added().map((p) => this.#fetchList(p))]);
    await this.#saveAdded();
    const changed = await this.#publish();
    return { state: this.#state, changed };
  }

  async #refreshGo(): Promise<void> {
    if (this.#options.goKey?.() === false) return;
    let list: OpenCodeModel[];
    try {
      list = await this.#download();
    } catch (error) {
      this.#go.error = { code: 'network', message: `model list: ${errorMessage(error)}` };
      return;
    }
    const fetchedAt = new Date().toISOString();
    const chat = list.filter((m) => m.type === 'chat');
    await writeFileAtomic(this.#options.cacheFile, `${JSON.stringify({ version: 1, fetchedAt, list: chat } satisfies CacheFile)}\n`);
    this.#applyGo(chat, 'live', fetchedAt);
  }

  async #download(): Promise<OpenCodeModel[]> {
    const body = await fetchJson(this.#options.fetch, this.#options.url ?? CATALOG_URL, { accept: 'application/json', maxBytes: MAX_BODY_BYTES, timeoutMs: this.#options.timeoutMs });
    if (!isRecord(body) || !Array.isArray(body['data'])) throw new Error('unexpected response: no data array');
    const list = (body['data'] as unknown[]).filter((m): m is OpenCodeModel => isRecord(m) && typeof m['id'] === 'string');
    if (list.length === 0) throw new Error('empty model list');
    return list;
  }

  #applyGo(list: OpenCodeModel[], source: CatalogState['source'], fetchedAt: string): void {
    const { modelsJson, models } = buildCatalog(list, this.#builtins.get(OPENCODE_GO) ?? new Map(), { allowLoopbackHttp: this.#options.allowLoopbackHttp === true });
    this.#go = { models, json: modelsJson, source, fetchedAt, error: null };
  }

  /** Checks llama.cpp's address before anything is stored (its key is saved in between). */
  prepareLlama(input: LlamaInput): LlamaInput {
    return cleanLlama(input);
  }

  /** Connects llama.cpp (or changes its address) with what `prepareLlama` returned, and fetches its list. */
  async saveLlama(clean: LlamaInput): Promise<CatalogState> {
    this.#llama = { ...clean, listed: this.#llama?.baseUrl === clean.baseUrl ? this.#llama.listed : [], fetchedAt: null, error: null };
    return this.refreshLlama();
  }

  async removeLlama(): Promise<CatalogState> {
    this.#llama = null;
    return this.#commit();
  }

  /**
   * Asks pi for llama.cpp's list again: what is loaded changes outside the app.
   * Calls during a fetch share one more after it, as it may have started before what they saw.
   */
  refreshLlama(): Promise<CatalogState> {
    if (!this.#llamaFetch) {
      return (this.#llamaFetch = this.#fetchLlama().finally(() => {
        this.#llamaFetch = null;
      }));
    }
    return (this.#llamaAgain ??= this.#llamaFetch.catch(() => undefined).then(() => {
      this.#llamaAgain = null;
      return this.refreshLlama();
    }));
  }

  async #fetchLlama(): Promise<CatalogState> {
    const llama = this.#llama;
    if (!llama) return this.#state;
    await this.#fetchList(llama);
    // Not when it was removed or changed meanwhile.
    return this.#llama === llama ? this.#commit() : this.#state;
  }

  /** Has pi load a llama.cpp model whose thinking levels it has not seen, then list them. */
  async loadLlama(id: string): Promise<CatalogState> {
    const llama = this.#llama;
    const model = llama?.listed.find((m) => m.id === id);
    if (!llama || !model) throw new AppFailure('not-found', `unknown llama.cpp model ${id}`);
    if (model.reasoning) return this.#state;
    await this.#fetchList(llama, id);
    if (this.#llama !== llama) return this.#state;
    const state = await this.#commit();
    if (llama.error) throw new AppFailure(llama.error.code, llama.error.message);
    return state;
  }

  /**
   * Checks an OpenAI-compatible provider before anything is stored (its key is saved in between).
   * @returns Its id (a new one without `id`) and the cleaned input.
   */
  prepareCompatible(input: CompatibleInput, id?: string): { id: string; input: CompatibleInput } {
    if (id !== undefined && !this.#compatible.some((p) => p.id === id)) throw new AppFailure('not-found', `unknown provider ${id}`);
    if (id === undefined && this.#compatible.length >= MAX_COMPATIBLE_PROVIDERS) throw new AppFailure('invalid-argument', `at most ${MAX_COMPATIBLE_PROVIDERS} providers`);
    return { id: id ?? `custom-${randomBytes(4).toString('hex')}`, input: cleanCompatible(input) };
  }

  /** Stores a provider `prepareCompatible` checked and fetches its list. */
  async saveCompatible(id: string, input: CompatibleInput): Promise<CatalogState> {
    const old = this.#compatible.find((p) => p.id === id);
    const stored: StoredCompatible = { id, ...input, settings: old?.settings ?? {}, listed: old?.baseUrl === input.baseUrl ? old.listed : [], fetchedAt: null, error: null };
    this.#compatible = old ? this.#compatible.map((p) => (p === old ? stored : p)) : [...this.#compatible, stored];
    await this.#fetchList(stored);
    return this.#commit();
  }

  /** Replaces a provider's model settings (no fetch: the list stays). */
  async setCompatibleSettings(id: string, raw: unknown): Promise<CatalogState> {
    const stored = this.#compatible.find((p) => p.id === id);
    if (!stored) throw new AppFailure('not-found', `unknown provider ${id}`);
    stored.settings = cleanSettings(raw);
    return this.#commit();
  }

  async removeCompatible(id: string): Promise<CatalogState> {
    if (!this.#compatible.some((p) => p.id === id)) throw new AppFailure('not-found', `unknown provider ${id}`);
    this.#compatible = this.#compatible.filter((p) => p.id !== id);
    return this.#commit();
  }

  #added(): Array<StoredLlama | StoredCompatible> {
    return [...(this.#llama ? [this.#llama] : []), ...this.#compatible];
  }

  /** @param load A llama.cpp model to load first. */
  async #fetchList(p: StoredLlama | StoredCompatible, load?: string): Promise<void> {
    const compatible = 'id' in p;
    const source = compatible ? `${p.baseUrl}/models` : p.baseUrl;
    try {
      const key = (await this.#options.keyOf?.(compatible ? p.id : LLAMA_CPP)) ?? null;
      if (compatible) {
        const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
        const body = await fetchJson(this.#options.fetch, source, { accept: 'application/json', maxBytes: MAX_BODY_BYTES, timeoutMs: this.#options.timeoutMs ?? 10_000, headers });
        p.listed = parseCompatibleList(body);
        p.skipped = skippedModels(body);
      } else {
        if (!this.#options.listLlama) throw new Error('pi is not available');
        p.listed = llamaModels(await this.#options.listLlama(p.baseUrl, key, load));
      }
      p.fetchedAt = new Date().toISOString();
      p.error = null;
    } catch (error) {
      p.error = { code: 'network', message: `${source}: ${errorMessage(error)}` };
    }
  }

  async #commit(): Promise<CatalogState> {
    await this.#saveAdded();
    await this.#publish();
    return this.#state;
  }

  /** Rebuilds the state and pi's files, and announces them. */
  async #publish(): Promise<boolean> {
    const changed = await this.#write();
    this.emit('updated', this.#state);
    if (changed) this.emit('modelsJsonChanged', {});
    return changed;
  }

  async #write(): Promise<boolean> {
    const configs = addedConfigs(this.#compatible);
    const providers = { ...(this.#llama ? { [LLAMA_CPP]: { baseUrl: this.#llama.baseUrl } } : {}), ...configs };
    const { models, source, fetchedAt, error } = this.#go;
    this.#state = {
      models: [...models, ...this.#others, ...modelInfos(LLAMA_CPP, this.#llama?.listed ?? []), ...addedModelInfos(configs)], source, fetchedAt, error,
      llama: this.#llama && withoutList(this.#llama),
      compatible: this.#compatible.map(withoutList),
    };
    const dir = path.dirname(this.#options.modelsJsonFile);
    const [a, b] = await Promise.all([writeIfChanged(this.#options.modelsJsonFile, this.#go.json), writeIfChanged(path.join(dir, ADDED_PROVIDERS_FILE), providers)]);
    // pi reads llama.cpp's list from its own store, not from these files; a changed one restarts pi
    // all the same. pi orders it by what is loaded, which alone changes nothing.
    const llamaList = signature(this.#llama?.listed ?? []);
    const llamaChanged = llamaList !== this.#llamaList;
    this.#llamaList = llamaList;
    return a || b || llamaChanged;
  }

  async #loadAdded(): Promise<void> {
    this.#llama = null;
    this.#compatible = [];
    const raw = await readJson(this.#options.addedFile);
    if (!isRecord(raw) || raw['version'] !== 1) return;
    const status = (v: Record<string, unknown>): FetchStatus => ({
      fetchedAt: typeof v['fetchedAt'] === 'string' ? v['fetchedAt'] : null,
      error: isRecord(v['error']) ? (v['error'] as unknown as AppError) : null,
    });
    // A file that no longer passes the checks (edited by hand, an older format) is dropped entry by entry.
    if (isRecord(raw['llama'])) {
      try {
        this.#llama = { ...cleanLlama(raw['llama'] as unknown as LlamaInput), ...status(raw['llama']), listed: llamaModels(raw['llama']['listed']) };
        this.#llamaList = signature(this.#llama.listed);
      } catch (error) {
        console.error(`nullcode: dropping the stored llama.cpp provider: ${errorMessage(error)}`);
      }
    }
    for (const v of Array.isArray(raw['compatible']) ? raw['compatible'] : []) {
      if (!isRecord(v) || typeof v['id'] !== 'string' || !COMPATIBLE_ID.test(v['id'])) continue;
      let input: CompatibleInput;
      try {
        input = cleanCompatible(v as unknown as CompatibleInput);
      } catch (error) {
        console.error(`nullcode: dropping the stored provider ${v['id']}: ${errorMessage(error)}`);
        continue;
      }
      // Settings a newer check rejects are dropped alone: the provider and its key stay.
      let settings: CompatibleSettings = {};
      try {
        settings = cleanSettings(v['settings'] ?? {});
      } catch (error) {
        console.error(`nullcode: dropping the model settings of ${v['id']}: ${errorMessage(error)}`);
      }
      this.#compatible.push({ id: v['id'], ...input, settings, ...status(v), listed: storedList(v['listed']), ...(typeof v['skipped'] === 'number' ? { skipped: v['skipped'] } : {}) });
    }
  }

  async #saveAdded(): Promise<void> {
    const file: AddedFile = { version: 1, llama: this.#llama, compatible: this.#compatible };
    await writeFileAtomic(this.#options.addedFile, `${JSON.stringify(file, null, 2)}\n`);
  }
}

/** The same for the same models in any order. */
function signature(models: readonly PiModelEntry[]): string {
  return JSON.stringify([...models].sort((a, b) => a.id.localeCompare(b.id)));
}

/** What the renderer gets of a stored provider: the list itself reaches it as models. */
function withoutList<T extends { listed: unknown }>({ listed: _, ...rest }: T): Omit<T, 'listed'> {
  return rest;
}

/** @returns Whether the file changed. */
async function writeIfChanged(file: string, content: unknown): Promise<boolean> {
  const text = `${JSON.stringify(content, null, 2)}\n`;
  let previous: string | null = null;
  try {
    previous = await readFile(file, 'utf8');
  } catch {
    // First run: no file yet.
  }
  if (previous === text) return false;
  await writeFileAtomic(file, text);
  return true;
}

async function readBuiltins(dir: string, provider: string): Promise<Map<string, PiModelEntry>> {
  try {
    return parseBuiltins(JSON.parse(await readFile(path.join(dir, `${provider}.json`), 'utf8')));
  } catch (error) {
    console.error(`nullcode: cannot read pi's built-in ${provider} models: ${errorMessage(error)}`);
    return new Map();
  }
}
