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

export function pickerMatch({ keyed, query }: PickerFilter): (m: ModelInfo) => boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return (m) => {
    if (!keyed.has(m.provider)) return false;
    const hay = `${m.name} ${m.id}`.toLowerCase();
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

/** Settings → Providers: connected providers first, then the rest; each part by name. */
export function providerRowOrder<T extends { name: string; connected: boolean }>(rows: readonly T[], locale: string): T[] {
  return [...rows].sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name, locale, { sensitivity: 'base' }));
}

/** The level pi uses when the model lacks the wanted one (pi-ai `clampThinkingLevel`): the next higher, else the next lower. */
export function clampLevel(levels: readonly ThinkingLevel[], wanted: ThinkingLevel): ThinkingLevel {
  const at = THINKING_LEVELS.indexOf(wanted);
  return [...THINKING_LEVELS.slice(at), ...THINKING_LEVELS.slice(0, at).reverse()].find((l) => levels.includes(l)) ?? 'off';
}
