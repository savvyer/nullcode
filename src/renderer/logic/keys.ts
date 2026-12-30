import { DICTATION_KEY } from '../../shared/speech.ts';

/** What a shortcut reads of a `KeyboardEvent`. */
export interface KeyPress { key: string; code: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

/**
 * The key as a shortcut names it. A layout without Latin letters (Russian) gives its own character,
 * so there the key's place on the keyboard tells; a Latin layout (Dvorak) is taken at its word.
 * Not with Alt: AltGr, which Windows reports as Ctrl+Alt, types letters such as "ś".
 */
function keyName(e: KeyPress): string {
  if (/^[\x20-\x7e]+$/.test(e.key) || e.altKey) return e.key.toLowerCase();
  return e.code === 'Comma' ? ',' : /^Key([A-Z])$/.exec(e.code)?.[1]?.toLowerCase() ?? e.key;
}

/** A modifier on its own, as `AppSettings.dictationKey` names it; null for a shortcut. */
export function loneModifier(combo: string): { name: 'meta' | 'alt' | 'control'; side: 'left' | 'right' } | null {
  const [, name, side] = /^(meta|alt|control)(left|right)$/.exec(combo) ?? [];
  return name ? { name: name as 'meta' | 'alt' | 'control', side: side as 'left' | 'right' } : null;
}

export const modifiersDown = (e: KeyPress): number => [e.metaKey, e.ctrlKey, e.altKey, e.shiftKey].filter(Boolean).length;

/** Editing and window keys: the text field or the system's menu acts on them. */
const SYSTEM_KEYS = ['mod+a', 'mod+c', 'mod+v', 'mod+x', 'mod+y', 'mod+z', 'mod+q', 'mod+w', 'mod+h', 'mod+m', 'mod+shift+v', 'mod+shift+z'];

/** The shortcut being pressed, as `matchesCombo` takes it; null while only modifiers are down. */
export function pressedCombo(e: KeyPress): string | null {
  if (['Meta', 'Control', 'Shift', 'Alt', 'AltGraph', 'CapsLock'].includes(e.key)) return null;
  return `${e.metaKey || e.ctrlKey ? 'mod+' : ''}${e.shiftKey ? 'shift+' : ''}${e.altKey ? 'alt+' : ''}${keyName(e)}`;
}

/**
 * Whether dictation can have the key; `taken`: the app's shortcuts. Modifiers on their own: ⌘ and ⌥ on a
 * Mac, elsewhere Ctrl, since the Windows key opens the Start menu and the right Alt is AltGr.
 */
export function checkDictationKey(combo: string, taken: readonly string[], mac: boolean): 'ok' | 'unusable' | 'taken' {
  if (!DICTATION_KEY.test(combo)) return 'unusable';
  const modifier = loneModifier(combo)?.name;
  if (modifier) return (modifier === 'control') === mac ? 'unusable' : 'ok';
  return taken.includes(combo) || SYSTEM_KEYS.includes(combo) ? 'taken' : 'ok';
}

/** `combo` as in `KeyBinding` (src/renderer/types.ts). */
export function matchesCombo(combo: string, e: KeyPress): boolean {
  const [, mod, shift, key] = /^(mod\+(shift\+)?)?(.+)$/.exec(combo)!;
  return (!mod || ((e.metaKey || e.ctrlKey) && e.shiftKey === !!shift)) && keyName(e) === key;
}
