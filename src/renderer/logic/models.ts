/**
 * The model picker's list: models grouped by provider in `PROVIDERS` order, filtered by a search
 * query. Pure, so tests run it without a DOM.
 */
import { parseModelRef, providerName, PROVIDERS, type ModelInfo } from '../../shared/api.ts';

/** A titled run of picker rows; `key` is unique among the groups (a provider id, or a feature's own key). */
export interface ModelGroup { key: string; name: string; models: ModelInfo[] }

/** Which models the picker offers and the search narrows to. */
export interface PickerFilter {
  /** Providers that have a key; only their models are offered. With none, every provider is offered, so the picker is not empty before the first key. */
  keyed: ReadonlySet<string>;
  /** The selected `provider/id`; its provider is always offered. */
  current: string;
  /** Search text: every word must occur in the model's name or id (case-insensitive). */
  query: string;
}

/** Whether a model is offered under the filter and matches its query. */
export function pickerMatch({ keyed, current, query }: PickerFilter): (m: ModelInfo) => boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const currentProvider = current ? parseModelRef(current).provider : '';
  return (m) => {
    if (keyed.size > 0 && !keyed.has(m.provider) && m.provider !== currentProvider) return false;
    const hay = `${m.name} ${m.id}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  };
}

/**
 * Groups and filters models.
 * @param models The catalog.
 * @param filter Offered providers, the current model and the search text.
 * @returns Non-empty groups, models sorted by name.
 */
export function modelGroups(models: readonly ModelInfo[], filter: PickerFilter): ModelGroup[] {
  const keep = pickerMatch(filter);
  const groups: ModelGroup[] = [];
  for (const p of PROVIDERS) {
    const list = models.filter((m) => m.provider === p.id && keep(m)).sort((a, b) => a.name.localeCompare(b.name));
    if (list.length > 0) groups.push({ key: p.id, name: providerName(p.id), models: list });
  }
  return groups;
}
