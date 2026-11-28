/**
 * Favorite models: uses counted per model and local day, the most used of a rolling window first.
 * Pure, so tests run it without a DOM.
 */
import { isRecord } from '../../shared/guards.ts';
import type { ModelInfo } from '../../shared/api.ts';
import { pickerMatch, type PickerFilter } from './models.ts';

/** Uses per model and local day: `{ "provider/id": { "2026-11-28": 3 } }`. */
export type ModelUsage = Record<string, Record<string, number>>;

/** Length of the window in days (today included). */
export const USAGE_WINDOW_DAYS = 30;
/** Most favorites the picker shows. */
export const FAVORITES_LIMIT = 5;

/** Local calendar day of a time, `YYYY-MM-DD` (sorts like the date). */
function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The first day inside the window that ends today. */
function windowStart(now: number): string {
  const d = new Date(now);
  return dayKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() - (USAGE_WINDOW_DAYS - 1)).getTime());
}

/**
 * Reads stored usage: keeps the window's days and drops anything malformed (localStorage is not trusted).
 * @param stored Parsed storage value.
 * @param now Current time (ms).
 */
export function loadUsage(stored: unknown, now: number): ModelUsage {
  const out: ModelUsage = {};
  if (!isRecord(stored)) return out;
  const first = windowStart(now);
  for (const [ref, days] of Object.entries(stored)) {
    if (!isRecord(days)) continue;
    const kept = Object.entries(days).filter((e): e is [string, number] => /^\d{4}-\d{2}-\d{2}$/.test(e[0]) && e[0] >= first && typeof e[1] === 'number' && Number.isFinite(e[1]) && e[1] > 0);
    if (kept.length > 0) out[ref] = Object.fromEntries(kept);
  }
  return out;
}

/**
 * Counts one use of a model today and drops days that left the window.
 * @returns New usage.
 */
export function recordUse(usage: ModelUsage, ref: string, now: number): ModelUsage {
  const first = windowStart(now);
  const day = dayKey(now);
  const next: ModelUsage = {};
  for (const [r, days] of Object.entries(usage)) {
    const kept = Object.entries(days).filter(([d]) => d >= first);
    if (kept.length > 0) next[r] = Object.fromEntries(kept);
  }
  next[ref] = { ...next[ref], [day]: (next[ref]?.[day] ?? 0) + 1 };
  return next;
}

/**
 * The most used models of the window, most used first (ties by name), filtered like the picker's groups.
 * @param lookup A catalog model by ref (refs no longer listed are skipped).
 * @returns At most `FAVORITES_LIMIT` models; empty when nothing was used in the window.
 */
export function favoriteModels(usage: ModelUsage, lookup: (ref: string) => ModelInfo | undefined, now: number, filter: PickerFilter): ModelInfo[] {
  const keep = pickerMatch(filter);
  const first = windowStart(now);
  const counts: Array<[ModelInfo, number]> = [];
  for (const [ref, days] of Object.entries(usage)) {
    const m = lookup(ref);
    const n = Object.entries(days).reduce((sum, [d, c]) => (d >= first ? sum + c : sum), 0);
    if (m && n > 0 && keep(m)) counts.push([m, n]);
  }
  return counts.sort((a, b) => b[1] - a[1] || a[0].name.localeCompare(b[0].name)).slice(0, FAVORITES_LIMIT).map(([m]) => m);
}
