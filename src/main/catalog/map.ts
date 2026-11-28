/**
 * Maps the OpenCode Go model list (`https://opencode.ai/inference/go/v1/models`, public, no key) to
 * pi's models.json and to the pickers' `ModelInfo` (src/main/pi/pi-rpc.md §8). Pure: tests run it on a
 * saved copy of the live list (test/fixtures/opencode-go-models.json).
 *
 * Rules:
 * - Only `type: "chat"` models with a known `recommended_api` are kept.
 * - APIs: `chat-completions` → `openai-completions`, `responses` → `openai-responses`,
 *   `messages` → `anthropic-messages` (base URL without the trailing `/v1`: the Anthropic SDK adds
 *   `/v1/messages`), `interactions` → `google-generative-ai` (base URL of the `generate-content`
 *   API when listed; pi has no Interactions API client).
 * - Ids pi already ships (pi-ai `providers/data/opencode-go.json`) get `modelOverrides` for data
 *   fields only (name, limits, input, cost), keeping pi's `api`, `baseUrl`, `compat` and
 *   `thinkingLevelMap`, which pi tunes per API. New ids get full `models[]` entries.
 */
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';
import { modelRef, OPENCODE_GO, type ModelInfo } from '../../shared/api.ts';

/** The fields of one OpenCode list entry nullcode reads. */
export interface OpenCodeModel {
  id: string;
  name?: string;
  type?: string;
  recommended_api?: string;
  api?: Record<string, { base_url?: string } | undefined>;
  capabilities?: { reasoning?: { supported?: boolean; effort?: string[]; toggle?: boolean; default?: { type?: string; value?: string } } };
  limit?: { context?: number; output?: number };
  modalities?: { input?: string[] };
  cost?: { text?: { input?: PriceWithCache; output?: Price } };
}
interface CacheRates { read?: number; write?: number | Record<string, number> }
interface Price { price?: number; overrides?: Array<{ when?: { context?: { gt?: number } }; price?: number; cache?: CacheRates }> }
interface PriceWithCache extends Price { cache?: CacheRates }

/** pi model cost (USD per million tokens), with context-size tiers. */
export interface PiCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<{ inputTokensAbove: number; input: number; output: number; cacheRead: number; cacheWrite: number }>;
}

/** A model as pi knows it (models.json `models[]` entry, or a bundled built-in). */
export interface PiModelEntry {
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  reasoning: boolean;
  input: Array<'text' | 'image'>;
  contextWindow: number;
  maxTokens: number;
  cost: PiCost;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  compat?: Record<string, unknown>;
}

/** Data-only patch of a built-in model (`modelOverrides[id]`). */
export type PiModelOverride = Pick<PiModelEntry, 'name' | 'input' | 'contextWindow' | 'maxTokens' | 'cost'>;

/** `<agent dir>/models.json` as nullcode writes it. */
export interface ModelsJson {
  providers: { [OPENCODE_GO]: { modelOverrides: Record<string, PiModelOverride>; models: PiModelEntry[] } };
}

const API_MAP: Record<string, { api: string; from: string[] }> = {
  'chat-completions': { api: 'openai-completions', from: ['chat-completions'] },
  responses: { api: 'openai-responses', from: ['responses'] },
  messages: { api: 'anthropic-messages', from: ['messages'] },
  interactions: { api: 'google-generative-ai', from: ['generate-content', 'interactions'] },
};

/** Compat flags pi's built-ins carry per API (pi-ai 1.6.0 data); new models of that API get them too. */
const DEFAULT_COMPAT: Record<string, Record<string, unknown>> = {
  'openai-completions': { supportsStore: false, supportsStrictMode: true, maxTokensField: 'max_tokens' },
  'openai-responses': { sessionAffinityFormat: 'openai-nosession' },
};

const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback);

/** Cache write rate: a number, or the shortest-duration entry of a per-duration table. */
function writeRate(value: CacheRates['write'], fallback: number): number {
  if (typeof value === 'number') return num(value, fallback);
  if (value && typeof value === 'object') {
    const first = Object.values(value)[0];
    return num(first, fallback);
  }
  return fallback;
}

/**
 * Converts OpenCode prices to pi's cost record.
 * @param cost The entry's `cost`.
 * @returns pi cost with tiers from `overrides` (`when.context.gt`).
 */
export function mapCost(cost: OpenCodeModel['cost']): PiCost {
  const input = cost?.text?.input;
  const output = cost?.text?.output;
  const base = {
    input: num(input?.price, 0),
    output: num(output?.price, 0),
    cacheRead: num(input?.cache?.read, 0),
    cacheWrite: writeRate(input?.cache?.write, 0),
  };
  const thresholds = new Set<number>();
  for (const o of [...(input?.overrides ?? []), ...(output?.overrides ?? [])]) {
    const gt = o.when?.context?.gt;
    if (typeof gt === 'number') thresholds.add(gt);
  }
  if (thresholds.size === 0) return base;
  const tiers = [...thresholds].sort((a, b) => a - b).map((gt) => {
    const i = input?.overrides?.find((o) => o.when?.context?.gt === gt);
    const o = output?.overrides?.find((x) => x.when?.context?.gt === gt);
    return {
      inputTokensAbove: gt,
      input: num(i?.price, base.input),
      output: num(o?.price, base.output),
      cacheRead: num(i?.cache?.read, base.cacheRead),
      cacheWrite: writeRate(i?.cache?.write, base.cacheWrite),
    };
  });
  return { ...base, tiers };
}

/**
 * Builds pi's `thinkingLevelMap` from OpenCode effort values (`none`, `minimal`, ..., `max`).
 * pi treats a missing `xhigh`/`max` as unsupported and a missing lower level as supported, so
 * every level is set explicitly. `off` maps to `none` when listed; with `toggle` (thinking can be
 * switched off) it stays default; otherwise it is unsupported.
 * @param reasoning The entry's `capabilities.reasoning`.
 * @returns The map, or undefined when the list names no effort values (pi defaults apply).
 */
export function mapThinkingLevels(reasoning: NonNullable<OpenCodeModel['capabilities']>['reasoning']): PiModelEntry['thinkingLevelMap'] {
  const effort = reasoning?.effort;
  if (!reasoning?.supported || !Array.isArray(effort) || effort.length === 0) return undefined;
  const map: Partial<Record<ThinkingLevel, string | null>> = {};
  if (effort.includes('none')) map.off = 'none';
  else if (!reasoning.toggle) map.off = null;
  for (const level of THINKING_LEVELS) {
    if (level === 'off') continue;
    map[level] = effort.includes(level) ? level : null;
  }
  return map;
}

/**
 * Effort levels pi accepts for a model (same rule as pi-ai `getSupportedThinkingLevels`).
 * @param model `reasoning` and `thinkingLevelMap` of the effective model.
 * @returns Levels, lowest first.
 */
export function supportedLevels(model: Pick<PiModelEntry, 'reasoning' | 'thinkingLevelMap'>): ThinkingLevel[] {
  if (!model.reasoning) return ['off'];
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    if (level === 'xhigh' || level === 'max') return mapped !== undefined;
    return true;
  });
}

/**
 * Converts one OpenCode entry to a pi model.
 * @param entry List entry.
 * @param options See `MapOptions`.
 * @returns The model, or null when it is not a chat model, its API is unknown or its base URL is not allowed.
 */
export function mapModel(entry: OpenCodeModel, options: MapOptions = {}): PiModelEntry | null {
  if (entry.type !== 'chat' || typeof entry.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.id)) return null;
  const mapping = entry.recommended_api ? API_MAP[entry.recommended_api] : undefined;
  if (!mapping) return null;
  const allowed = options.allowLoopbackHttp ? /^(https:\/\/|http:\/\/127\.0\.0\.1:\d+\/)/ : /^https:\/\//;
  const baseUrlRaw = mapping.from.map((name) => entry.api?.[name]?.base_url).find((url): url is string => typeof url === 'string' && allowed.test(url));
  if (!baseUrlRaw) return null;
  const baseUrl = mapping.api === 'anthropic-messages' ? baseUrlRaw.replace(/\/v1\/?$/, '') : baseUrlRaw.replace(/\/$/, '');
  const reasoning = entry.capabilities?.reasoning?.supported === true;
  const model: PiModelEntry = {
    id: entry.id,
    name: typeof entry.name === 'string' && entry.name ? entry.name : entry.id,
    api: mapping.api,
    baseUrl,
    reasoning,
    input: (entry.modalities?.input ?? []).some((m) => m.startsWith('image/')) ? ['text', 'image'] : ['text'],
    contextWindow: num(entry.limit?.context, 128_000),
    maxTokens: num(entry.limit?.output, 16_384),
    cost: mapCost(entry.cost),
  };
  const levels = reasoning ? mapThinkingLevels(entry.capabilities?.reasoning) : undefined;
  if (levels) model.thinkingLevelMap = levels;
  const compat = DEFAULT_COMPAT[mapping.api];
  if (compat) model.compat = { ...compat };
  return model;
}

/** Catalog default effort (`capabilities.reasoning.default`), when it is a pi level. */
function defaultEffort(entry: OpenCodeModel): ThinkingLevel | null {
  const value = entry.capabilities?.reasoning?.default;
  if (value?.type !== 'effort' || typeof value.value !== 'string') return null;
  return isThinkingLevel(value.value) ? value.value : null;
}

/** Mapping options. */
export interface MapOptions {
  /**
   * Also accept `http://127.0.0.1:<port>/` base URLs (only the e2e mode sets it, to point a
   * seeded cache entry at a local fake server). Otherwise base URLs must be https.
   */
  allowLoopbackHttp?: boolean;
}

/**
 * Builds models.json and the picker list from the OpenCode list.
 * @param list The `data` array of the OpenCode response.
 * @param builtins pi's bundled opencode-go models by id.
 * @returns `modelsJson` to write and `models` for the UI (in list order).
 */
export function buildCatalog(list: OpenCodeModel[], builtins: ReadonlyMap<string, PiModelEntry>, options: MapOptions = {}): { modelsJson: ModelsJson; models: ModelInfo[] } {
  const overrides: Record<string, PiModelOverride> = {};
  const added: PiModelEntry[] = [];
  const models: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const mapped = mapModel(entry, options);
    if (!mapped || seen.has(mapped.id)) continue;
    seen.add(mapped.id);
    const builtin = builtins.get(mapped.id);
    let effective: PiModelEntry;
    if (builtin) {
      overrides[mapped.id] = { name: mapped.name, input: mapped.input, contextWindow: mapped.contextWindow, maxTokens: mapped.maxTokens, cost: mapped.cost };
      effective = { ...builtin, ...overrides[mapped.id] };
    } else {
      added.push(mapped);
      effective = mapped;
    }
    models.push(toModelInfo(effective, defaultEffort(entry), OPENCODE_GO));
  }
  return { modelsJson: { providers: { [OPENCODE_GO]: { modelOverrides: overrides, models: added } } }, models };
}

/**
 * Picker entry for a pi model.
 * @param model Effective pi model.
 * @param catalogDefault Default effort from the catalog.
 * @param provider pi provider id.
 * @returns The `ModelInfo`.
 */
export function toModelInfo(model: PiModelEntry, catalogDefault: ThinkingLevel | null, provider: string): ModelInfo {
  const effortLevels = supportedLevels(model);
  return {
    ref: modelRef(provider, model.id),
    id: model.id,
    name: model.name,
    provider,
    api: model.api,
    reasoning: model.reasoning,
    effortLevels,
    defaultEffort: catalogDefault && effortLevels.includes(catalogDefault) ? catalogDefault : null,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: model.input,
    cost: { input: model.cost.input, output: model.cost.output, cacheRead: model.cost.cacheRead, cacheWrite: model.cost.cacheWrite },
    // OpenCode Go lists some models at price 0, but every Go model needs the subscription.
    free: provider !== OPENCODE_GO && model.cost.input === 0 && model.cost.output === 0,
  };
}

/**
 * Reads one provider's bundled pi-ai model data (`{ [api]: { "chat:<id>": model } }`); image and
 * classifier models are dropped.
 * @param data Parsed `providers/data/<provider>.json`.
 * @returns Models by id.
 */
export function parseBuiltins(data: unknown): Map<string, PiModelEntry> {
  const out = new Map<string, PiModelEntry>();
  if (typeof data !== 'object' || data === null) return out;
  for (const group of Object.values(data as Record<string, unknown>)) {
    if (typeof group !== 'object' || group === null) continue;
    for (const model of Object.values(group as Record<string, unknown>)) {
      const m = model as Partial<PiModelEntry> & { type?: string };
      if (typeof m.id === 'string' && typeof m.api === 'string' && (m.type === undefined || m.type === 'chat')) out.set(m.id, m as PiModelEntry);
    }
  }
  return out;
}
