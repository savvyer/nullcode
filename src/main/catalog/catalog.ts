/**
 * The model catalog. OpenCode Go's list is fetched at app start and on demand only (no polling),
 * cached in userData, mapped to pi's `<agent dir>/models.json`; offline it falls back to the cache,
 * then to pi's bundled list. Every other provider in `PROVIDERS` uses pi's bundled list as is
 * (pi-ai `providers/data/<id>.json`, no network). pi reads models.json when a runtime is created,
 * so a refresh that changes it emits `modelsJsonChanged` and the session service restarts pi
 * processes.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { OPENCODE_GO, parseModelRef, PROVIDERS, type CatalogState, type ModelInfo } from '../../shared/api.ts';
import { errorMessage, type AppError } from '../../shared/errors.ts';
import { Emitter } from '../../shared/emitter.ts';
import { isRecord, readJson, writeFileAtomic } from '../fs-util.ts';
import { buildCatalog, parseBuiltins, toModelInfo, type OpenCodeModel, type PiModelEntry } from './map.ts';

/** Public model list endpoint (no key, no credentials). */
export const CATALOG_URL = 'https://opencode.ai/inference/go/v1/models';
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** `fetch`-compatible function (Electron `net.fetch` in the app, a fake in tests). */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Cache file content. */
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
}

/** Events of the catalog. */
export interface CatalogEvents {
  /** The list or its fetch error changed (forwarded to the renderer). */
  updated: CatalogState;
  /** A refresh rewrote models.json; running pi processes still use the old one. */
  modelsJsonChanged: Record<string, never>;
}

/** Catalog with cache and models.json writer. */
export class ModelCatalog extends Emitter<CatalogEvents> {
  readonly #options: CatalogOptions;
  /** pi's bundled models by provider, then id. */
  #builtins = new Map<string, Map<string, PiModelEntry>>();
  /** Picker entries of every provider but OpenCode Go (whose list comes from OpenCode), in `PROVIDERS` order. */
  #others: ModelInfo[] = [];
  #state: CatalogState = { models: [], source: 'builtin', fetchedAt: null, error: null };
  #inflight: Promise<{ state: CatalogState; changed: boolean }> | null = null;

  constructor(options: CatalogOptions) {
    super();
    this.#options = options;
  }

  /** Current list. */
  get state(): CatalogState {
    return this.#state;
  }

  /**
   * Looks up a model of the current list.
   * @param ref `provider/id`.
   * @returns The model (also one pi bundles but the fetched list lacks), or undefined.
   */
  find(ref: string): ModelInfo | undefined {
    const listed = this.#state.models.find((m) => m.ref === ref);
    if (listed) return listed;
    const { provider, id } = parseModelRef(ref);
    const builtin = this.#builtins.get(provider)?.get(id);
    return builtin ? toModelInfo(builtin, null, provider) : undefined;
  }

  /**
   * Loads pi's built-ins and the cache, and writes models.json from them (no network).
   * @returns Whether models.json changed.
   */
  async init(): Promise<boolean> {
    const dir = this.#options.builtinsDir;
    if (dir) {
      this.#builtins = new Map(await Promise.all(PROVIDERS.map(async (p) => [p.id, await readBuiltins(dir, p.id)] as const)));
      this.#others = PROVIDERS.filter((p) => p.id !== OPENCODE_GO).flatMap((p) => [...(this.#builtins.get(p.id)?.values() ?? [])].map((m) => toModelInfo(m, null, p.id)));
    }
    const cache = await readJson(this.#options.cacheFile);
    if (isRecord(cache) && cache['version'] === 1 && Array.isArray(cache['list']) && typeof cache['fetchedAt'] === 'string') {
      return this.#apply((cache as unknown as CacheFile).list, 'cache', cache['fetchedAt'], null);
    }
    const go = [...(this.#builtins.get(OPENCODE_GO)?.values() ?? [])].map((m) => toModelInfo(m, null, OPENCODE_GO));
    this.#state = { models: [...go, ...this.#others], source: 'builtin', fetchedAt: null, error: null };
    return this.#writeModelsJson({ providers: { [OPENCODE_GO]: { modelOverrides: {}, models: [] } } });
  }

  /**
   * Fetches the live list; on failure keeps the current list and records the error.
   * Concurrent calls share one request.
   * @returns The new state and whether models.json changed.
   */
  refresh(): Promise<{ state: CatalogState; changed: boolean }> {
    this.#inflight ??= this.#refresh().finally(() => {
      this.#inflight = null;
    });
    return this.#inflight;
  }

  async #refresh(): Promise<{ state: CatalogState; changed: boolean }> {
    let list: OpenCodeModel[];
    try {
      list = await this.#download();
    } catch (error) {
      const failure: AppError = { code: 'network', message: `model list: ${errorMessage(error)}` };
      this.#state = { ...this.#state, error: failure };
      this.emit('updated', this.#state);
      return { state: this.#state, changed: false };
    }
    const fetchedAt = new Date().toISOString();
    const chat = list.filter((m) => m.type === 'chat');
    await writeFileAtomic(this.#options.cacheFile, `${JSON.stringify({ version: 1, fetchedAt, list: chat } satisfies CacheFile)}\n`);
    const changed = await this.#apply(chat, 'live', fetchedAt, null);
    this.emit('updated', this.#state);
    if (changed) this.emit('modelsJsonChanged', {});
    return { state: this.#state, changed };
  }

  async #download(): Promise<OpenCodeModel[]> {
    const response = await this.#options.fetch(this.#options.url ?? CATALOG_URL, {
      method: 'GET',
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(this.#options.timeoutMs ?? 15_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > MAX_BODY_BYTES) throw new Error(`response too large (${length} bytes)`);
    const text = await response.text();
    if (text.length > MAX_BODY_BYTES) throw new Error('response too large');
    const body = JSON.parse(text) as unknown;
    if (!isRecord(body) || !Array.isArray(body['data'])) throw new Error('unexpected response: no data array');
    const list = (body['data'] as unknown[]).filter((m): m is OpenCodeModel => isRecord(m) && typeof m['id'] === 'string');
    if (list.length === 0) throw new Error('empty model list');
    return list;
  }

  async #apply(list: OpenCodeModel[], source: CatalogState['source'], fetchedAt: string, error: AppError | null): Promise<boolean> {
    const { modelsJson, models } = buildCatalog(list, this.#builtins.get(OPENCODE_GO) ?? new Map(), { allowLoopbackHttp: this.#options.allowLoopbackHttp === true });
    this.#state = { models: [...models, ...this.#others], source, fetchedAt, error };
    return this.#writeModelsJson(modelsJson);
  }

  async #writeModelsJson(content: unknown): Promise<boolean> {
    const text = `${JSON.stringify(content, null, 2)}\n`;
    let previous: string | null = null;
    try {
      previous = await readFile(this.#options.modelsJsonFile, 'utf8');
    } catch {
      // First run: no models.json yet.
    }
    if (previous === text) return false;
    await writeFileAtomic(this.#options.modelsJsonFile, text);
    return true;
  }
}

/** Reads one provider's bundled models; a missing or broken file yields none (logged). */
async function readBuiltins(dir: string, provider: string): Promise<Map<string, PiModelEntry>> {
  try {
    return parseBuiltins(JSON.parse(await readFile(path.join(dir, `${provider}.json`), 'utf8')));
  } catch (error) {
    console.error(`nullcode: cannot read pi's built-in ${provider} models: ${errorMessage(error)}`);
    return new Map();
  }
}
