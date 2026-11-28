/**
 * UI locale: Russian and English. `L(ru, en)` translates at render time; `T(ru, en)` declares a
 * translatable value once (feature names, panel labels) and `tx` reads it in the current locale.
 * The i18n feature owns switching (it persists the choice through `settings.set`).
 */
import { signal } from '@preact/signals';
import type { Language } from '../shared/api.ts';

/** Each UI language (`LANGUAGES`) in its own name. */
export const LANGUAGE_NAMES: Record<Language, string> = { ru: 'Русский', en: 'English' };
/** A value declared in both languages. */
export interface Tx { ru: string; en: string }

/** The current locale; set from app settings at startup. */
export const locale = signal<Language>('ru');

/**
 * Translates at the moment text is produced (inside render).
 * @param ru Russian text.
 * @param en English text.
 * @returns The text of the current locale.
 */
export const L = (ru: string, en: string): string => (locale.value === 'en' ? en : ru);

/**
 * Declares a translatable value for metadata read later with `tx`.
 * @param ru Russian text.
 * @param en English text.
 * @returns `{ ru, en }`.
 */
export const T = (ru: string, en: string): Tx => ({ ru, en });

/**
 * Reads a translatable value.
 * @param value A `Tx`, a plain string (shown as is) or nothing.
 * @returns Text in the current locale ("" for nothing).
 */
export const tx = (value: Tx | string | null | undefined): string => (value == null ? '' : typeof value === 'string' ? value : value[locale.value]);
