import { LLAMA_CPP, LLAMA_CPP_NAME, PROVIDERS, type CatalogState, type ModelInfo } from '../../shared/api.ts';
import { THINKING_LEVELS, type ThinkingLevel } from '../../shared/pi-types.ts';

export interface ProviderLabel { id: string; name: string }

/** Every provider in picker order: nullcode's, then llama.cpp and the added OpenAI-compatible ones. */
export function providerList(catalog: CatalogState | null): ProviderLabel[] {
  return [
    ...PROVIDERS.map((p) => ({ id: p.id, name: p.name })),
    ...(catalog?.llama ? [{ id: LLAMA_CPP, name: LLAMA_CPP_NAME }] : []),
    ...(catalog?.compatible ?? []).map((p) => ({ id: p.id, name: p.name })),
  ];
}

export function providerLabel(catalog: CatalogState | null, id: string): string {
  return providerList(catalog).find((p) => p.id === id)?.name ?? id;
}

/** A titled run of picker rows; `key` is unique among the groups (a provider id, or a feature's own key). */
export interface ModelGroup { key: string; name: string; models: ModelInfo[] }

export interface PickerFilter {
  /** Providers that have a key: only their models are offered (none without keys). */
  keyed: ReadonlySet<string>;
  query: string;
}

/** The words of a search, every one of which must match. */
const queryWords = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/** What a search matches in a model. */
const modelHay = (m: ModelInfo): string => `${m.name} ${m.id}`.toLowerCase();

export function pickerMatch({ keyed, query }: PickerFilter): (m: ModelInfo) => boolean {
  const words = queryWords(query);
  return (m) => {
    if (!keyed.has(m.provider)) return false;
    const hay = modelHay(m);
    return words.every((w) => hay.includes(w));
  };
}

export function modelGroups(models: readonly ModelInfo[], filter: PickerFilter, providers: readonly ProviderLabel[] = providerList(null)): ModelGroup[] {
  const keep = pickerMatch(filter);
  const groups: ModelGroup[] = [];
  for (const p of providers) {
    const list = models.filter((m) => m.provider === p.id && keep(m)).sort((a, b) => a.name.localeCompare(b.name));
    if (list.length > 0) groups.push({ key: p.id, name: p.name, models: list });
  }
  return groups;
}

/** What Settings → Providers searches in a provider before its models: its names and ids. */
export interface ProviderHay { names: readonly string[]; ids: readonly string[] }

/**
 * Whether a provider matches the search, and which of its `models` do when the provider alone does
 * not: every word must be in the provider's text or, with it, in one model's name or id, so
 * "openrouter kimi" finds OpenRouter's Kimi models.
 */
export function providerHit(p: ProviderHay, models: readonly ModelInfo[], query: string): { match: boolean; models: ModelInfo[] } {
  const words = queryWords(query);
  const own = [...p.names, ...p.ids].join(' ').toLowerCase();
  if (words.every((w) => own.includes(w))) return { match: true, models: [] };
  const hits = models.filter((m) => { const hay = modelHay(m); return words.every((w) => own.includes(w) || hay.includes(w)); });
  return { match: hits.length > 0, models: hits };
}

/** The level pi uses when the model lacks the wanted one (pi-ai `clampThinkingLevel`): the next higher, else the next lower. */
export function clampLevel(levels: readonly ThinkingLevel[], wanted: ThinkingLevel): ThinkingLevel {
  const at = THINKING_LEVELS.indexOf(wanted);
  return [...THINKING_LEVELS.slice(at), ...THINKING_LEVELS.slice(0, at).reverse()].find((l) => levels.includes(l)) ?? 'off';
}
