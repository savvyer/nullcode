/** What the bundled model recognizes (`SPEECH` in scripts/fetch-tools.mjs). */
export const SPEECH_LANGUAGES = ['en', 'ru', 'uk'] as const;
export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number];
/**
 * What is looked for in a recording. Not Ukrainian: short Russian phrases are often taken for it, so
 * it is only recognized when set.
 */
export const DETECTED_LANGUAGES = ['en', 'ru'] as const satisfies readonly SpeechLanguage[];
export type DetectedLanguage = (typeof DETECTED_LANGUAGES)[number];
/** `auto` finds the language in the recording. */
export const SPEECH_LANGUAGE_CHOICES = ['auto', ...SPEECH_LANGUAGES] as const;
export type SpeechLanguageChoice = (typeof SPEECH_LANGUAGE_CHOICES)[number];

export interface SpeechText {
  /** The whole recording so far. */
  text: string;
  /** The language the detector was last sure of; null before that, and when the language is set. */
  detected: DetectedLanguage | null;
}

/** Of the audio: mono 32-bit floats. */
export const SAMPLE_RATE = 16_000;
export const MAX_SPEECH_SECONDS = 300;
/** Most audio in one `speech.push`. */
export const MAX_SPEECH_PUSH_BYTES = 10 * SAMPLE_RATE * 4;

export function joinSamples(parts: readonly Float32Array[]): Float32Array<ArrayBuffer> {
  const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return all;
}

/** A microphone as the page's `enumerateDevices` tells it; the id means nothing outside this profile. */
export interface MicrophoneChoice { id: string; name: string }

/**
 * What starts and ends dictation: a shortcut written as in `KeyBinding` (src/renderer/types.ts), a
 * modifier on its own as its lowercase `KeyboardEvent.code` (`metaright`), or '' for none.
 */
export const defaultDictationKey = (platform: string): string => (platform === 'darwin' ? 'metaright' : 'controlright');
/** Besides modifiers, a letter or digit with ⌘ or Ctrl, or an F key: anything else is typed text. */
export const DICTATION_KEY = /^(?:(?:meta|alt|control)(?:left|right)|mod\+(?:shift\+)?[a-z0-9]|(?:mod\+(?:shift\+)?)?f(?:[1-9]|1[0-2]))$/;
