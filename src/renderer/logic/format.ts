import type { Language } from '../../shared/api.ts';

/** Last segment of a path with `/` or `\` separators; `p` itself when it has no name (a root). */
export function baseOf(p: string): string {
  return p.replace(/[/\\]+$/, '').split(/[/\\]/).pop() || p;
}

/** Token counts as in the prototype: `950`, `8.8k`, `128k`, `1.0M`. */
export function fmtK(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k`;
  return String(Math.round(n));
}

/** File sizes: `512 Б`, `1.5 КБ`, `2.0 MB`. */
export function fmtSize(bytes: number, lang: Language): string {
  const u = lang === 'en' ? ['B', 'KB', 'MB'] : ['Б', 'КБ', 'МБ'];
  if (bytes < 1024) return `${bytes} ${u[0]}`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(bytes < 10240 ? 1 : 0)} ${u[1]}`;
  return `${(bytes / 1048576).toFixed(1)} ${u[2]}`;
}

/**
 * Durations of tool calls and thinking: `<0,1 с` / `<0.1s`, `0,4 с` / `0.4s`, `12 с` / `12s`,
 * `2 мин 5 с` / `2m 5s`.
 */
export function fmtDuration(ms: number | null | undefined, lang: Language): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '';
  if (ms < 50) return lang === 'en' ? '<0.1s' : '<0,1 с';
  const s = ms / 1000;
  // Rounded before the split: 119.6 s is 2m 0s, not 1m 60s.
  const whole = Math.round(s);
  if (whole < 60) {
    const v = s < 10 ? (Math.round(s * 10) / 10).toFixed(1) : String(whole);
    return lang === 'en' ? `${v}s` : `${v.replace('.', ',')} с`;
  }
  const m = Math.floor(whole / 60);
  const r = whole % 60;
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

/** Sidebar times as in the prototype: `сейчас`, `5 мин`, `2 ч`, `вчера`, `пн`, `12 нояб`. */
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

const AGO_UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [['year', 365 * 86_400_000], ['month', 30 * 86_400_000], ['day', 86_400_000], ['hour', 3_600_000], ['minute', 60_000]];
const AGO: Record<Language, Intl.RelativeTimeFormat> = { ru: new Intl.RelativeTimeFormat('ru'), en: new Intl.RelativeTimeFormat('en') };

/** Message times: `just now`, `1 minute ago`, `2 hours ago` / `только что`, `1 минуту назад`. */
export function fmtAgo(at: number, now: number, lang: Language): string {
  const diff = now - at;
  for (const [unit, ms] of AGO_UNITS) if (diff >= ms) return AGO[lang].format(-Math.floor(diff / ms), unit);
  return lang === 'en' ? 'just now' : 'только что';
}

const DAY_MONTH: Record<Language, Intl.DateTimeFormat> = {
  ru: new Intl.DateTimeFormat('ru', { day: 'numeric', month: 'long' }),
  en: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' }),
};

/** Full local time: `16 December 2026, 5:33pm` / `16 декабря 2026, 17:33`. */
export function fmtFullTime(at: number, lang: Language): string {
  const d = new Date(at);
  const h = d.getHours();
  const min = String(d.getMinutes()).padStart(2, '0');
  const time = lang === 'en' ? `${h % 12 || 12}:${min}${h < 12 ? 'am' : 'pm'}` : `${h}:${min}`;
  return `${DAY_MONTH[lang].format(d)} ${d.getFullYear()}, ${time}`;
}
