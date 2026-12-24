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

/** `combo` as in `KeyBinding` (src/renderer/types.ts). */
export function matchesCombo(combo: string, e: KeyPress): boolean {
  const [, mod, shift, key] = /^(mod\+(shift\+)?)?(.+)$/.exec(combo)!;
  return (!mod || ((e.metaKey || e.ctrlKey) && e.shiftKey === !!shift)) && keyName(e) === key;
}
