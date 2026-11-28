/**
 * Number, size, duration and relative-time formatting for the UI. Pure: the locale and the
 * current time are parameters.
 */
import type { Language } from '../../shared/api.ts';

/**
 * Last segment of a path with `/` or `\` separators (trailing separators ignored).
 * @param p Absolute or relative path.
 * @returns The folder or file name; `p` itself when it has no name (a root).
 */
export function baseOf(p: string): string {
  return p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || p;
}

/**
 * Token counts as in the prototype: `950`, `8.8k`, `128k`, `1.0M`.
 * @param n Token count.
 * @returns Short text.
 */
export function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/**
 * File sizes: `512 Б`, `1.5 КБ`, `2.0 MB`.
 * @param bytes Size in bytes.
 * @param lang Language.
 * @returns Short text.
 */
export function fmtSize(bytes: number, lang: Language): string {
  const u = lang === 'en' ? ['B', 'KB', 'MB'] : ['Б', 'КБ', 'МБ'];
  if (bytes < 1024) return `${bytes} ${u[0]}`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} ${u[1]}`;
  return `${(bytes / 1048576).toFixed(1)} ${u[2]}`;
}

/**
 * Durations of tool calls and thinking: `<0,1 с` / `<0.1s`, `0,4 с` / `0.4s`, `12 с` / `12s`,
 * `2 мин 5 с` / `2m 5s`.
 * @param ms Milliseconds; null, undefined, negative or non-finite means unknown.
 * @param lang Language.
 * @returns Short text, or "" when the duration is unknown.
 */
export function fmtDuration(ms: number | null | undefined, lang: Language): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 50) return lang === 'en' ? '<0.1s' : '<0,1 с';
  const s = ms / 1000;
  if (s < 60) {
    const v = s < 10 ? (Math.round(s * 10) / 10).toFixed(1) : String(Math.round(s));
    return lang === 'en' ? `${v}s` : `${v.replace('.', ',')} с`;
  }
  const m = Math.floor(s / 60);
  const r = Math.round(s % 60);
  return lang === 'en' ? `${m}m ${r}s` : `${m} мин ${r} с`;
}

const WEEKDAYS: Record<Language, string[]> = {
  ru: ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'],
  en: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
};
const MONTHS: Record<Language, string[]> = {
  ru: ['янв', 'февр', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сент', 'окт', 'нояб', 'дек'],
  en: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],
};

/**
 * Sidebar times as in the prototype: `сейчас`, `5 мин`, `2 ч`, `вчера`, `пн`, `12 нояб`.
 * @param iso ISO time.
 * @param now Current time in ms.
 * @param lang Language.
 * @returns Short text ("" for an invalid time).
 */
export function fmtWhen(iso: string, now: number, lang: Language): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '';
  const diff = Math.max(0, now - t);
  const min = Math.floor(diff / 60_000);
  if (min < 1) return lang === 'en' ? 'now' : 'сейчас';
  if (min < 60) return lang === 'en' ? `${min}m` : `${min} мин`;
  const date = new Date(t);
  const today = new Date(now);
  const startOfToday = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
  if (t >= startOfToday) return lang === 'en' ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 60)} ч`;
  const days = Math.ceil((startOfToday - t) / 86_400_000);
  if (days <= 1) return lang === 'en' ? 'yesterday' : 'вчера';
  if (days < 7) return WEEKDAYS[lang][date.getDay()]!;
  const label = `${date.getDate()} ${MONTHS[lang][date.getMonth()]}`;
  return date.getFullYear() === today.getFullYear() ? label : `${label} ${date.getFullYear()}`;
}
