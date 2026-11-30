import { providerName, PROVIDERS, type ModelInfo } from '../../shared/api.ts';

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

export function modelGroups(models: readonly ModelInfo[], filter: PickerFilter): ModelGroup[] {
  const keep = pickerMatch(filter);
  const groups: ModelGroup[] = [];
  for (const p of PROVIDERS) {
    const list = models.filter((m) => m.provider === p.id && keep(m)).sort((a, b) => a.name.localeCompare(b.name));
    if (list.length > 0) groups.push({ key: p.id, name: providerName(p.id), models: list });
  }
  return groups;
}
