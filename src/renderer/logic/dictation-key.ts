import { matchesCombo, type KeyPress } from './keys.ts';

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
  now(): number;
  /** Calls `run` later; returns what stops it. */
  after(ms: number, run: () => void): () => void;
}

interface Held {
  /** `KeyboardEvent.code` of a modifier on its own, null for a shortcut. */
  modifier: string | null;
  since: number;
  /** This press started the recording. */
  started: boolean;
  /** The recording was on already: letting go ends it. */
  ends: boolean;
  stopTimer: () => void;
}

const MODIFIER = /^(?:meta|alt|control)(?:left|right)$/;
export const isModifierKey = (combo: string): boolean => MODIFIER.test(combo);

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
    if (isModifierKey(combo)) {
      if (e.code.toLowerCase() !== combo) {
        if (!e.repeat) this.other(e.key);
      } else if (!this.#held && !e.repeat && [e.metaKey, e.ctrlKey, e.altKey, e.shiftKey].filter(Boolean).length <= 1) {
        this.#pressModifier(e.code);
      }
      return false;
    }
    if (!matchesCombo(combo, e)) return false;
    if (e.repeat || this.#held) return true;
    const started = !this.#d.recording();
    this.#held = { modifier: null, since: this.#d.now(), started, ends: false, stopTimer: () => {} };
    if (started) this.#d.start();
    else this.#d.stop();
    return true;
  }

  /** macOS reports no release of a letter while ⌘ is down, so any release ends a shortcut's hold. */
  up(e: { code: string }): void {
    const held = this.#held;
    if (!held || (held.modifier !== null && held.modifier !== e.code)) return;
    this.#letGo();
    if (held.modifier === null) {
      if (held.started && this.#d.now() - held.since >= HOLD_MS) this.#d.stop();
    } else if (held.started || held.ends) this.#d.stop();
    else this.#d.start();
  }

  /** Another key or a mouse button went down: a held modifier belongs to it. */
  other(key?: string): void {
    const held = this.#held;
    if (!held || held.modifier === null) return;
    this.#letGo();
    // Esc ends a recording by itself, and keeps the text.
    if (held.started && key !== 'Escape') this.#d.cancel();
  }

  /** The window lost the keyboard, so the release will not come. */
  blur(): void {
    const held = this.#held;
    if (!held) return;
    this.#letGo();
    if (held.started && (held.modifier !== null || this.#d.now() - held.since >= HOLD_MS)) this.#d.stop();
  }

  #pressModifier(code: string): void {
    const held: Held = { modifier: code, since: this.#d.now(), started: false, ends: this.#d.recording(), stopTimer: () => {} };
    this.#held = held;
    if (held.ends) return;
    held.stopTimer = this.#d.after(HOLD_MS, () => {
      held.started = true;
      this.#d.start();
    });
  }

  #letGo(): void {
    this.#held?.stopTimer();
    this.#held = null;
  }
}
