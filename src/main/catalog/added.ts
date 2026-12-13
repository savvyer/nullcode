/**
 * Added providers (src/shared/api.ts `LLAMA_CPP`, `COMPATIBLE_ID`): checking what the user entered,
 * reading the servers' model lists, and the provider configs runtime-env registers with pi. Pure
 * and free of Node APIs, like map.ts: the renderer mock builds its catalog with it.
 *
 * - llama.cpp: `GET <server>/models`, which a router and a single-model server both answer, and
 *   `/props` when it lists unloaded models (are they loaded on request?); pi talks to `<server>/v1`. Models, context and compat follow pi's own llama.cpp provider
 *   (extensions/llama/provider.js `toPiModel`, pi 1.8.0), which `--no-extensions` keeps out. Thinking
 *   is not declared: pi then sends no thinking parameters, and the server's own setting
 *   (`--reasoning-effort`, the chat template) decides, while its reasoning still reaches pi.
 * - OpenAI-compatible: `GET <baseUrl>/models`. Fields some servers add are read when present
 *   (context, output limit, reasoning, vision); the user's `CompatibleSettings` win over them.
 * - A provider config never holds a key: runtime-env adds it from the environment.
 */
import { LLAMA_CPP, LLAMA_CPP_NAME, MAX_SETTINGS_BYTES, MODEL_FIELDS, MODEL_REF, type CompatibleInput, type CompatibleSettings, type LlamaInput } from '../../shared/api.ts';
import { AppFailure } from '../../shared/errors.ts';
import { isThinkingLevel, THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';
import { isRecord } from '../../shared/guards.ts';
import { toModelInfo, type PiModelEntry } from './map.ts';
import type { ModelInfo } from '../../shared/api.ts';

/** A model as its server listed it, reduced to what nullcode uses. */
export interface ListedModel {
  id: string;
  contextWindow?: number;
  maxTokens?: number;
  reasoning?: boolean;
  levels?: ThinkingLevel[];
  image?: boolean;
}

/** A model config as runtime-env registers it: `PiModelEntry` plus the user's extra fields. */
type AddedModel = PiModelEntry & Record<string, unknown>;

/** What runtime-env passes to `pi.registerProvider` (with the key added). */
export interface AddedProviderConfig {
  name: string;
  baseUrl: string;
  api: 'openai-completions';
  models: AddedModel[];
}

const DEFAULT_CONTEXT = 128_000;
const DEFAULT_MAX_TOKENS = 16_384;
const MAX_TOKENS_LIMIT = 100_000_000;
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LLAMA_COMPAT = { supportsStore: false, supportsReasoningEffort: false, supportsUsageInStreaming: true, supportsStrictMode: false, maxTokensField: 'max_tokens' };

const validModelId = (id: unknown): id is string => typeof id === 'string' && MODEL_REF.test(`x/${id}`);
const positive = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);
const bad = (message: string): never => {
  throw new AppFailure('invalid-argument', message);
};

/**
 * Any host, local network ones included, over http or https; no credentials, query or fragment (a
 * key goes in the key field, never into a URL that is written to a file).
 * @returns The URL without trailing slashes, and without a trailing `/v1` when `stripV1`.
 */
function normalizeUrl(raw: string, stripV1: boolean): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return bad('the address must be a full URL, e.g. http://127.0.0.1:8080/v1');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') bad('the address must start with http:// or https://');
  if (url.username || url.password || url.search || url.hash) bad('the address must have no user, password, query or fragment');
  let pathname = url.pathname.replace(/\/+$/, '');
  if (stripV1) pathname = pathname.replace(/\/v1$/, '');
  return `${url.origin}${pathname}`;
}

export function cleanLlama(input: LlamaInput): LlamaInput {
  return { baseUrl: normalizeUrl(input.baseUrl, true) };
}

export function cleanCompatible(input: CompatibleInput): CompatibleInput {
  const name = input.name.trim();
  if (!name) bad('the name is empty');
  return { name, baseUrl: normalizeUrl(input.baseUrl, false) };
}

const MAX_SETTINGS_MODELS = 512;

/** Path of a value for messages: `models["x"].maxTokens`. */
const at = (...keys: string[]): string => keys.map((k, i) => (i === 0 ? k : /^[A-Za-z_]\w*$/.test(k) ? `.${k}` : `[${JSON.stringify(k)}]`)).join('');

function object(value: unknown, where: string): Record<string, unknown> {
  return isRecord(value) ? value : bad(`${where} must be an object {…}`);
}

const CHECKS: Record<(typeof MODEL_FIELDS)[number], (v: unknown, where: string) => void> = {
  name: (v, w) => { if (typeof v !== 'string' || !v.trim()) bad(`${w} must be a non-empty string`); },
  contextWindow: (v, w) => { if (!positive(v) || (v as number) > MAX_TOKENS_LIMIT) bad(`${w} must be a whole number of tokens`); },
  maxTokens: (v, w) => { if (!positive(v) || (v as number) > MAX_TOKENS_LIMIT) bad(`${w} must be a whole number of tokens`); },
  reasoning: (v, w) => { if (typeof v !== 'boolean') bad(`${w} must be true or false`); },
  thinkingLevelMap: (v, w) => {
    for (const [level, value] of Object.entries(object(v, w))) {
      if (!isThinkingLevel(level)) bad(`${at(w, level)}: unknown level (${THINKING_LEVELS.join(', ')})`);
      if (value !== null && typeof value !== 'string') bad(`${at(w, level)} must be a string sent to the server, or null to hide the level`);
    }
  },
  input: (v, w) => { if (!Array.isArray(v) || !v.includes('text') || !v.every((x) => x === 'text' || x === 'image')) bad(`${w} must be ["text"] or ["text", "image"]`); },
  compat: (v, w) => { object(v, w); },
  samplingParams: (v, w) => { object(v, w); },
  inputLimits: (v, w) => { object(v, w); },
  promptCache: (v, w) => { object(v, w); },
  cost: (v, w) => {
    const price = (x: unknown, where: string) => { if (typeof x !== 'number' || !Number.isFinite(x) || x < 0) bad(`${where} must be a price in USD per million tokens`); };
    for (const [k, x] of Object.entries(object(v, w))) {
      if (k !== 'tiers') {
        price(x, at(w, k));
        continue;
      }
      if (!Array.isArray(x)) bad(`${at(w, k)} must be a list of tiers`);
      (x as unknown[]).forEach((tier, i) => {
        const fields = object(tier, `${at(w, k)}[${i}]`);
        for (const f of ['inputTokensAbove', 'input', 'output', 'cacheRead', 'cacheWrite']) price(fields[f], at(`${at(w, k)}[${i}]`, f));
      });
    }
  },
};

/**
 * Checks what the user wrote against the fields of pi's model config nullcode passes on; pi would
 * reject or misread anything else.
 */
export function cleanSettings(raw: unknown): CompatibleSettings {
  const root = object(raw, 'the settings');
  if (new TextEncoder().encode(JSON.stringify(root)).length > MAX_SETTINGS_BYTES) bad('the settings are larger than 256 KB');
  for (const key of Object.keys(root)) if (key !== 'compat' && key !== 'models') bad(`"${key}" is not a setting (use "compat" and "models")`);
  const out: CompatibleSettings = {};
  if (root['compat'] !== undefined) out.compat = object(root['compat'], 'compat');
  if (root['models'] !== undefined) {
    const models = object(root['models'], 'models');
    if (Object.keys(models).length > MAX_SETTINGS_MODELS) bad(`at most ${MAX_SETTINGS_MODELS} models`);
    out.models = {};
    for (const [id, value] of Object.entries(models)) {
      if (!validModelId(id)) bad(`${at('models', id)}: not a model id pi accepts`);
      const fields = object(value, at('models', id));
      for (const [key, v] of Object.entries(fields)) {
        const check = CHECKS[key as (typeof MODEL_FIELDS)[number]];
        if (!check) bad(`${at('models', id, key)}: not a model field (${MODEL_FIELDS.join(', ')})`);
        check(v, at('models', id, key));
      }
      out.models[id] = fields;
    }
  }
  return out;
}

function dataOf(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body) || !Array.isArray(body['data'])) throw new Error('unexpected response: no data array');
  return (body['data'] as unknown[]).filter((e): e is Record<string, unknown> => isRecord(e) && validModelId(e['id']));
}

/** A stored list as nullcode wrote it; entries a hand edit broke are dropped. */
export function storedList(value: unknown): ListedModel[] {
  return Array.isArray(value) ? value.filter((m): m is ListedModel => isRecord(m) && validModelId(m['id'])) : [];
}

function unique(models: ListedModel[]): ListedModel[] {
  return [...new Map(models.map((m) => [m.id, m])).values()];
}

/** llama.cpp's context: the loaded size, the `--ctx-size` it starts with, then the trained size (pi's `contextWindowOf`). */
function llamaContext(entry: Record<string, unknown>): number | undefined {
  const meta = isRecord(entry['meta']) ? entry['meta'] : {};
  const status = isRecord(entry['status']) ? entry['status'] : {};
  const args = Array.isArray(status['args']) ? status['args'] : [];
  let configured: number | undefined;
  for (let i = 0; i < args.length - 1; i++) {
    if (args[i] === '--ctx-size' || args[i] === '-c' || args[i] === '-ctx') configured = positive(Number(args[i + 1]));
  }
  return positive(meta['n_ctx']) ?? configured ?? positive(meta['n_ctx_train']) ?? positive(entry['context_length']);
}

/** Whether a llama.cpp list holds models a request must load first (then `autoload` matters). */
export function hasUnloaded(body: unknown): boolean {
  return dataOf(body).some((e) => isRecord(e['status']) && e['status']['value'] === 'unloaded');
}

/**
 * Drops decision-only models (they cannot chat), models that failed to load, and unloaded ones
 * when the router does not load models on request (`--no-models-autoload`), as pi's own provider does.
 */
export function parseLlamaList(body: unknown, autoload = true): ListedModel[] {
  const out: ListedModel[] = [];
  for (const entry of dataOf(body)) {
    const architecture = isRecord(entry['architecture']) ? entry['architecture'] : {};
    const inputs = Array.isArray(architecture['input_modalities']) ? architecture['input_modalities'] : [];
    const outputs = Array.isArray(architecture['output_modalities']) ? architecture['output_modalities'] : [];
    if (outputs.includes('decisions') && !outputs.includes('text')) continue;
    const status = isRecord(entry['status']) ? entry['status'] : {};
    if (status['failed'] === true || (!autoload && status['value'] === 'unloaded')) continue;
    const contextWindow = llamaContext(entry);
    out.push({ id: entry['id'] as string, ...(contextWindow ? { contextWindow } : {}), ...(inputs.includes('image') ? { image: true } : {}) });
  }
  return unique(out);
}

/**
 * Reads the fields that OpenAI's list lacks but some servers add: `context_length` (OpenRouter
 * style, Venice), `max_model_len` (vLLM), and Venice's `model_spec` (output limit, reasoning and
 * its effort options, vision).
 */
export function parseCompatibleList(body: unknown): ListedModel[] {
  const out: ListedModel[] = [];
  for (const entry of dataOf(body)) {
    const spec = isRecord(entry['model_spec']) ? entry['model_spec'] : {};
    const caps = isRecord(spec['capabilities']) ? spec['capabilities'] : {};
    const model: ListedModel = { id: entry['id'] as string };
    const contextWindow = positive(spec['availableContextTokens']) ?? positive(entry['context_length']) ?? positive(entry['max_model_len']) ?? positive(entry['context_window']);
    if (contextWindow) model.contextWindow = contextWindow;
    const maxTokens = positive(spec['maxCompletionTokens']);
    if (maxTokens) model.maxTokens = maxTokens;
    if (typeof caps['supportsReasoning'] === 'boolean') model.reasoning = caps['supportsReasoning'];
    if (model.reasoning && Array.isArray(caps['reasoningEffortOptions'])) {
      const levels = THINKING_LEVELS.filter((l) => (caps['reasoningEffortOptions'] as unknown[]).includes(l));
      if (levels.length > 0) model.levels = levels;
    }
    if (caps['supportsVision'] === true) model.image = true;
    out.push(model);
  }
  return unique(out);
}

export function llamaConfig(input: LlamaInput, listed: readonly ListedModel[]): AddedProviderConfig {
  const baseUrl = `${input.baseUrl}/v1`;
  const models = listed.map((m): AddedModel => {
    const contextWindow = m.contextWindow ?? DEFAULT_CONTEXT;
    // llama.cpp shares the context between prompt and reply, as pi's provider assumes.
    return { id: m.id, name: m.id, api: 'openai-completions', baseUrl, reasoning: false, input: m.image ? ['text', 'image'] : ['text'], contextWindow, maxTokens: contextWindow, cost: { ...FREE }, compat: { ...LLAMA_COMPAT } };
  });
  return { name: LLAMA_CPP_NAME, baseUrl, api: 'openai-completions', models };
}

/** Levels → pi's `thinkingLevelMap`: listed ones send their own name, the rest are hidden. */
function levelMap(levels: readonly ThinkingLevel[]): Record<ThinkingLevel, string | null> {
  return Object.fromEntries(THINKING_LEVELS.map((l) => [l, levels.includes(l) ? l : null])) as Record<ThinkingLevel, string | null>;
}

/** The listed models, then the ones only the settings name; the settings' fields over listed values. */
export function compatibleConfig(p: CompatibleInput & { settings: CompatibleSettings }, listed: readonly ListedModel[]): AddedProviderConfig {
  const own = p.settings.models ?? {};
  const all = [...listed, ...Object.keys(own).filter((id) => !listed.some((m) => m.id === id)).map((id): ListedModel => ({ id }))];
  const models = all.map((m): AddedModel => {
    const { compat, ...fields } = own[m.id] ?? {};
    const contextWindow = typeof fields['contextWindow'] === 'number' ? fields['contextWindow'] : m.contextWindow ?? DEFAULT_CONTEXT;
    const model: AddedModel = {
      id: m.id,
      name: m.id,
      api: 'openai-completions',
      baseUrl: p.baseUrl,
      reasoning: m.reasoning ?? false,
      input: m.image ? ['text', 'image'] : ['text'],
      contextWindow,
      // A context the user lowered also bounds the listed reply limit; their own maxTokens stays as written.
      maxTokens: Math.min(m.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
      cost: { ...FREE },
    };
    if (m.reasoning && m.levels) model.thinkingLevelMap = levelMap(m.levels);
    const merged = { ...p.settings.compat, ...(isRecord(compat) ? compat : {}) };
    if (Object.keys(merged).length > 0) model.compat = merged;
    // pi needs every rate: the ones the user left out stay 0.
    return { ...model, ...fields, ...(isRecord(fields['cost']) ? { cost: { ...FREE, ...fields['cost'] } } : {}) };
  });
  return { name: p.name, baseUrl: p.baseUrl, api: 'openai-completions', models };
}

/** pi's configs of the added providers, by id: llama.cpp first, then the OpenAI-compatible ones. */
export function addedConfigs(
  llama: (LlamaInput & { listed: readonly ListedModel[] }) | null,
  compatible: ReadonlyArray<CompatibleInput & { id: string; settings: CompatibleSettings; listed: readonly ListedModel[] }>,
): Record<string, AddedProviderConfig> {
  return Object.fromEntries([
    ...(llama ? [[LLAMA_CPP, llamaConfig(llama, llama.listed)] as const] : []),
    ...compatible.map((p) => [p.id, compatibleConfig(p, p.listed)] as const),
  ]);
}

/** Picker entries of the added providers' models. Their price is unknown (pi gets 0), so none is marked free. */
export function addedModelInfos(configs: Record<string, AddedProviderConfig>): ModelInfo[] {
  return Object.entries(configs).flatMap(([id, c]) => c.models.map((m) => ({ ...toModelInfo(m, null, id), free: false })));
}
