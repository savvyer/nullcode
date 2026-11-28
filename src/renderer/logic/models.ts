/**
 * The model picker's list: models grouped by provider in `PROVIDERS` order, filtered by a search
 * query. Pure, so tests run it without a DOM.
 */
import { parseModelRef, providerName, PROVIDERS, type ModelInfo } from '../../shared/api.ts';

export interface ModelGroup { provider: string; name: string; models: ModelInfo[] }

/**
 * Groups and filters models.
 * @param models The catalog.
 * @param keyed Providers that have a key; only their models are offered. With none, every
 *   provider is offered, so the picker is not empty before the first key.
 * @param current The selected `provider/id`; its provider is always offered.
 * @param query Search text: every word must occur in the model's name or id (case-insensitive).
 * @returns Non-empty groups, models sorted by name.
 */
export function modelGroups(models: readonly ModelInfo[], keyed: ReadonlySet<string>, current: string, query: string): ModelGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const currentProvider = current ? parseModelRef(current).provider : '';
  const offered = (provider: string) => keyed.size === 0 || keyed.has(provider) || provider === currentProvider;
  const groups: ModelGroup[] = [];
  for (const p of PROVIDERS) {
    if (!offered(p.id)) continue;
    const list = models
      .filter((m) => m.provider === p.id)
      .filter((m) => {
        const hay = `${m.name} ${m.id}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    if (list.length > 0) groups.push({ provider: p.id, name: providerName(p.id), models: list });
  }
  return groups;
}
