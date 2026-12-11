/**
 * Added providers (src/shared/api.ts `LLAMA_CPP`, `COMPATIBLE_ID`): checking what the user entered,
 * reading the servers' model lists, and the provider configs runtime-env registers with pi. Pure
 * and free of Node APIs, like map.ts: the renderer mock builds its catalog with it.
 *
 * - llama.cpp: `GET <server>/models`, which a router and a single-model server both answer; pi
 *   talks to `<server>/v1`. Models, context and compat follow pi's own llama.cpp provider
 *   (extensions/llama/provider.js `toPiModel`, pi 1.8.0), which `--no-extensions` keeps out. Thinking
 *   is not declared: pi then sends no thinking parameters, and the server's own setting
 *   (`--reasoning-effort`, the chat template) decides, while its reasoning still reaches pi.
 * - OpenAI-compatible: `GET <baseUrl>/models`. Fields some servers add are read when present
 *   (context, output limit, reasoning, vision); hand-set `ModelSettings` win over them.
 * - A provider config never holds a key: runtime-env adds it from the environment.
 */
import { COMPATIBLE_ID, MAX_TYPED_MODELS, MODEL_EXTRA_FIELDS, MODEL_REF, type CompatibleInput, type LlamaInput, type ModelSettings } from '../../shared/api.ts';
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
export type AddedModel = PiModelEntry & Record<string, unknown>;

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
const MAX_EXTRA_BYTES = 64 * 1024;
const FREE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const LLAMA_COMPAT = { supportsStore: false, supportsReasoningEffort: false, supportsUsageInStreaming: true, supportsStrictMode: false, maxTokensField: 'max_tokens' };

export const validModelId = (id: unknown): id is string => typeof id === 'string' && MODEL_REF.test(`x/${id}`);
const positive = (value: unknown): number | undefined => (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined);
const bad = (message: string): never => {
  throw new AppFailure('invalid-argument', message);
};

/**
 * Any host, local network ones included, over http or https; no credentials, query or fragment (a
 * key goes in the key field, never into a URL that is written to a file).
 * @returns The URL without trailing slashes, and without a trailing `/v1` when `stripV1`.
 */
export function normalizeUrl(raw: string, stripV1: boolean): string {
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

function jsonObject(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) bad(`${name} must be a JSON object`);
  if (new TextEncoder().encode(JSON.stringify(value)).length > MAX_EXTRA_BYTES) bad(`${name} is larger than 64 KB`);
  return value as Record<string, unknown>;
}

function cleanSettings(id: string, s: ModelSettings): ModelSettings {
  const out: ModelSettings = {};
  for (const key of ['contextWindow', 'maxTokens'] as const) {
    if (s[key] === undefined) continue;
    const n = s[key];
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_TOKENS_LIMIT) bad(`${id}: ${key} must be a whole number of tokens`);
    out[key] = n;
  }
  if (s.reasoning !== undefined) out.reasoning = s.reasoning === true;
  if (s.image !== undefined) out.image = s.image === true;
  if (s.levels !== undefined) {
    if (!s.levels.every((l) => isThinkingLevel(l))) bad(`${id}: unknown effort level`);
    out.levels = THINKING_LEVELS.filter((l) => s.levels!.includes(l));
  }
  if (s.extra !== undefined) {
    const extra = jsonObject(s.extra, `${id}: the extra settings`);
    for (const [key, value] of Object.entries(extra)) {
      if (!(MODEL_EXTRA_FIELDS as readonly string[]).includes(key)) bad(`${id}: "${key}" cannot be set here (allowed: ${MODEL_EXTRA_FIELDS.join(', ')})`);
      jsonObject(value, `${id}: ${key}`);
    }
    if (Object.keys(extra).length > 0) out.extra = extra;
  }
  return out;
}

/** Checks and cleans what the user entered (the bridge checked only types and lengths). */
export function cleanCompatible(input: CompatibleInput): CompatibleInput {
  const name = input.name.trim();
  if (!name) bad('the name is empty');
  const models = [...new Set(input.models.map((m) => m.trim()).filter(Boolean))];
  const badId = models.find((m) => !validModelId(m));
  if (badId) bad(`"${badId}" is not a model id pi accepts`);
  if (models.length > MAX_TYPED_MODELS) bad(`at most ${MAX_TYPED_MODELS} models`);
  const settings: Record<string, ModelSettings> = {};
  for (const [id, s] of Object.entries(input.settings)) {
    if (!validModelId(id)) bad(`"${id}" is not a model id pi accepts`);
    const cleaned = cleanSettings(id, s);
    if (Object.keys(cleaned).length > 0) settings[id] = cleaned;
  }
  return { name, baseUrl: normalizeUrl(input.baseUrl, false), models, settings, compat: jsonObject(input.compat, 'compat') };
}

export const isCompatibleId = (id: string): boolean => COMPATIBLE_ID.test(id);

function dataOf(body: unknown): Record<string, unknown>[] {
  if (!isRecord(body) || !Array.isArray(body['data'])) throw new Error('unexpected response: no data array');
  return (body['data'] as unknown[]).filter((e): e is Record<string, unknown> => isRecord(e) && validModelId(e['id']));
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

/** Drops decision-only models (they cannot chat) and models that failed to load. */
export function parseLlamaList(body: unknown): ListedModel[] {
  const out: ListedModel[] = [];
  for (const entry of dataOf(body)) {
    const architecture = isRecord(entry['architecture']) ? entry['architecture'] : {};
    const inputs = Array.isArray(architecture['input_modalities']) ? architecture['input_modalities'] : [];
    const outputs = Array.isArray(architecture['output_modalities']) ? architecture['output_modalities'] : [];
    if (outputs.includes('decisions') && !outputs.includes('text')) continue;
    if (isRecord(entry['status']) && entry['status']['failed'] === true) continue;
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
  return { name: 'llama.cpp', baseUrl, api: 'openai-completions', models };
}

/** Levels → pi's `thinkingLevelMap`: listed ones send their own name, the rest are hidden. */
function levelMap(levels: readonly ThinkingLevel[]): Record<ThinkingLevel, string | null> {
  return Object.fromEntries(THINKING_LEVELS.map((l) => [l, levels.includes(l) ? l : null])) as Record<ThinkingLevel, string | null>;
}

/** The listed models, then the typed ones the list lacks; hand-set values over listed ones. */
export function compatibleConfig(input: CompatibleInput, listed: readonly ListedModel[]): AddedProviderConfig {
  const all = [...listed, ...input.models.filter((id) => !listed.some((m) => m.id === id)).map((id): ListedModel => ({ id }))];
  const models = all.map((m): AddedModel => {
    const s = input.settings[m.id] ?? {};
    const contextWindow = s.contextWindow ?? m.contextWindow ?? DEFAULT_CONTEXT;
    const reasoning = s.reasoning ?? m.reasoning ?? false;
    const levels = s.levels ?? m.levels;
    const { compat, ...extra } = s.extra ?? {};
    const model: AddedModel = {
      id: m.id,
      name: m.id,
      api: 'openai-completions',
      baseUrl: input.baseUrl,
      reasoning,
      input: (s.image ?? m.image) ? ['text', 'image'] : ['text'],
      contextWindow,
      maxTokens: s.maxTokens ?? m.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, contextWindow),
      cost: { ...FREE },
    };
    if (reasoning && levels) model.thinkingLevelMap = levelMap(levels);
    const merged = { ...input.compat, ...(isRecord(compat) ? compat : {}) };
    if (Object.keys(merged).length > 0) model.compat = merged;
    return { ...model, ...extra };
  });
  return { name: input.name, baseUrl: input.baseUrl, api: 'openai-completions', models };
}

/** Picker entries of a provider's models. Their price is unknown (pi gets 0), so none is marked free. */
export function addedModelInfos(provider: string, config: AddedProviderConfig): ModelInfo[] {
  return config.models.map((m) => ({ ...toModelInfo(m, null, provider), free: false }));
}
