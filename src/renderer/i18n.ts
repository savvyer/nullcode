import { signal } from '@preact/signals';
import type { Language } from '../shared/api.ts';

export const LANGUAGE_NAMES: Record<Language, string> = { ru: 'Русский', en: 'English' };
export interface Tx { ru: string; en: string }

/** The current locale; set from app settings at startup. */
export const locale = signal<Language>('ru');

/** Translates at the moment text is produced (inside render). */
export const L = (ru: string, en: string): string => (locale.value === 'en' ? en : ru);

/** Declares a translatable value for metadata read later with `tx`. */
export const T = (ru: string, en: string): Tx => ({ ru, en });

export const tx = (value: Tx | string | null | undefined): string => (value == null ? '' : typeof value === 'string' ? value : value[locale.value]);

const RU_PLURAL = new Intl.PluralRules('ru');

/** "1 фоновая задача", "2 фоновые задачи", "5 фоновых задач". */
export function ruCount(n: number, one: string, few: string, many: string): string {
  const form = RU_PLURAL.select(n);
  return `${n} ${form === 'one' ? one : form === 'few' ? few : many}`;
}
