/**
 * The model picker's list: models grouped by provider in `PROVIDERS` order, filtered by a search
 * query, and the favorites (the models used most over a rolling window). Pure, so tests run it
 * without a DOM.
 */
import { parseModelRef, providerName, PROVIDERS, type ModelInfo } from '../../shared/api.ts';

export interface ModelGroup { provider: string; name: string; models: ModelInfo[] }

/** Which models the picker offers and the search narrows to. */
export interface PickerFilter {
  /** Providers that have a key; only their models are offered. With none, every provider is offered, so the picker is not empty before the first key. */
  keyed: ReadonlySet<string>;
  /** The selected `provider/id`; its provider is always offered. */
  current: string;
  /** Search text: every word must occur in the model's name or id (case-insensitive). */
  query: string;
}

/** A predicate for `PickerFilter`. */
function offeredMatching({ keyed, current, query }: PickerFilter): (m: ModelInfo) => boolean {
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
  const keep = offeredMatching(filter);
  const groups: ModelGroup[] = [];
  for (const p of PROVIDERS) {
    const list = models.filter((m) => m.provider === p.id && keep(m)).sort((a, b) => a.name.localeCompare(b.name));
    if (list.length > 0) groups.push({ provider: p.id, name: providerName(p.id), models: list });
  }
  return groups;
}

/** Uses per model and UTC day: `{ "provider/id": { "2026-11-28": 3 } }`. */
export type ModelUsage = Record<string, Record<string, number>>;

/** Length of the favorites window in days (today included). */
export const USAGE_WINDOW_DAYS = 30;
/** Most favorites the picker shows. */
export const FAVORITES_LIMIT = 5;

const DAY_MS = 86_400_000;
const dayKey = (t: number) => new Date(t).toISOString().slice(0, 10);

/**
 * Keeps the days inside the window and drops anything malformed (the value comes from localStorage).
 * @param usage Stored usage.
 * @param now Current time (ms).
 * @returns A new usage object without old or empty entries.
 */
export function pruneUsage(usage: unknown, now: number): ModelUsage {
  const out: ModelUsage = {};
  if (typeof usage !== 'object' || usage === null || Array.isArray(usage)) return out;
  const first = dayKey(now - (USAGE_WINDOW_DAYS - 1) * DAY_MS);
  for (const [ref, days] of Object.entries(usage as Record<string, unknown>)) {
    if (typeof days !== 'object' || days === null || Array.isArray(days)) continue;
    const kept = Object.entries(days as Record<string, unknown>).filter((e): e is [string, number] => /^\d{4}-\d{2}-\d{2}$/.test(e[0]) && e[0] >= first && typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] > 0);
    if (kept.length > 0) out[ref] = Object.fromEntries(kept);
  }
  return out;
}

/**
 * Counts one use of a model today.
 * @returns The new usage (pruned to the window).
 */
export function recordUse(usage: ModelUsage, ref: string, now: number): ModelUsage {
  const next = pruneUsage(usage, now);
  const day = dayKey(now);
  const days = { ...next[ref] };
  days[day] = (days[day] ?? 0) + 1;
  next[ref] = days;
  return next;
}

/**
 * The most used models of the window, most used first (ties by name), filtered like the groups.
 * @param models The catalog (refs no longer in it are skipped).
 * @param usage Stored usage.
 * @param now Current time (ms).
 * @param filter As for `modelGroups`.
 * @returns At most `FAVORITES_LIMIT` models; empty when nothing was used in the window.
 */
export function favoriteModels(models: readonly ModelInfo[], usage: ModelUsage, now: number, filter: PickerFilter): ModelInfo[] {
  const keep = offeredMatching(filter);
  const byRef = new Map(models.map((m) => [m.ref, m]));
  const counts: Array<[ModelInfo, number]> = [];
  for (const [ref, days] of Object.entries(pruneUsage(usage, now))) {
    const m = byRef.get(ref);
    if (m && keep(m)) counts.push([m, Object.values(days).reduce((a, b) => a + b, 0)]);
  }
  return counts.sort((a, b) => b[1] - a[1] || a[0].name.localeCompare(b[0].name)).slice(0, FAVORITES_LIMIT).map(([m]) => m);
}
