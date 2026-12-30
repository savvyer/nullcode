import { loneModifier, matchesCombo, modifiersDown, type KeyPress } from './keys.ts';

/** Held at least this long, the key records until it is let go; a shorter press turns the recording on or off. */
export const HOLD_MS = 300;

export interface DictationKeyDeps {
  /** As `AppSettings.dictationKey`. */
  combo(): string;
  recording(): boolean;
  start(): void;
  stop(): void;
  /** Ends the recording and takes its text back. */
  cancel(): void;
  /** Calls `run` later; returns what stops it. */
  after(ms: number, run: () => void): () => void;
}

interface Held {
  /** `KeyboardEvent.code` of a modifier on its own, null for a shortcut. */
  modifier: string | null;
  /** The modifier went down during a recording: letting go ends it. */
  ends: boolean;
  /** Down for `HOLD_MS`: the recording lasts as long as the press. */
  holding: boolean;
  stopTimer: () => void;
}

/**
 * The dictation key's presses. A modifier on its own may turn out to belong to another shortcut or a
 * click, so it acts only when let go alone or held for `HOLD_MS`; a shortcut acts at once.
 */
export class DictationKey {
  readonly #d: DictationKeyDeps;
  #held: Held | null = null;

  constructor(deps: DictationKeyDeps) {
    this.#d = deps;
  }

  /** Whether the press is taken: the page should not act on it. */
  down(e: KeyPress & { repeat: boolean }): boolean {
    const combo = this.#d.combo();
    if (!combo) return false;
    if (loneModifier(combo)) {
      if (e.repeat) return false;
      if (e.code.toLowerCase() !== combo) this.other(e.key);
      else if (!this.#held && modifiersDown(e) <= 1) this.#hold(e.code, this.#d.recording());
      return false;
    }
    if (!matchesCombo(combo, e)) return false;
    if (e.repeat || this.#held) return true;
    if (this.#d.recording()) this.#d.stop();
    else {
      this.#d.start();
      this.#hold(null, false);
    }
    return true;
  }

  /** macOS reports no release of a letter while ⌘ is down, so any release ends a shortcut's hold. */
  up(e: { code: string }): void {
    const held = this.#held;
    if (!held || (held.modifier !== null && held.modifier !== e.code)) return;
    this.#letGo();
    if (held.holding || held.ends) this.#d.stop();
    else if (held.modifier !== null) this.#d.start();
  }

  /** Another key or a mouse button went down: a held modifier belongs to it. */
  other(key?: string): void {
    const held = this.#held;
    if (!held || held.modifier === null) return;
    this.#letGo();
    // Esc ends a recording by itself, and keeps the text.
    if (held.holding && key !== 'Escape') this.#d.cancel();
  }

  /** The window lost the keyboard, so the release will not come. */
  blur(): void {
    const held = this.#held;
    this.#letGo();
    if (held?.holding) this.#d.stop();
  }

  #hold(modifier: string | null, ends: boolean): void {
    const held: Held = { modifier, ends, holding: false, stopTimer: () => {} };
    this.#held = held;
    if (ends) return;
    held.stopTimer = this.#d.after(HOLD_MS, () => {
      held.holding = true;
      if (modifier !== null) this.#d.start();
    });
  }

  #letGo(): void {
    this.#held?.stopTimer();
    this.#held = null;
  }
}
