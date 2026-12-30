import { DETECTED_LANGUAGES, SAMPLE_RATE, type DetectedLanguage, type SpeechLanguage, type SpeechText } from '../../shared/speech.ts';

/** `join`: continues the previous word without a space. */
interface Word { text: string; join?: boolean }
export type SpeechEvent = { type: 'commit' | 'replace'; words: Word[] } | { type: 'partial'; open: Word[]; tail: Word[] } | { type: 'eou'; p: number };
/** `language`: one of `DETECTED_LANGUAGES`, or `other`. */
export interface Heard { language: string; p: number }

/** What a dictation needs of the engine (engine.ts). Sessions are its handles. */
export interface Recognizer {
  open(language: SpeechLanguage): number;
  push(session: number, pcm: Float32Array): SpeechEvent[];
  finish(session: number): SpeechEvent[];
  free(session: number): void;
  /** Only the speech in the audio, end to end. */
  speechOf(pcm: Float32Array): Float32Array;
  /** Likeliest first. */
  languagesOf(speech: Float32Array): Heard[];
}

/*
 * How the language is found is what tinyasr's own web page does (web/index.html, LID_AT and LID_MOVE):
 * checks after so many seconds of speech, each with how sure it must be, and one more at the end when none was.
 */
const CHECKS = [{ seconds: 1, sure: 0.85 }, { seconds: 2, sure: 0.75 }, { seconds: 5, sure: 0.6 }, { seconds: 10, sure: 0.6 }, { seconds: 20, sure: 0.6 }] as const;
/** What moves a language an earlier check was sure of. */
const SURE_TO_MOVE = 0.8;
const FINAL = { minSeconds: 0.5, maxSeconds: 30, sure: 0.6, likeliest: 0.4 } as const;

/** From this probability on a pause (`eou`) ends the sentence. */
const SENTENCE_ENDS = 0.5;
/** Audio given to the recognizer at once, so that little of the next sentence comes with the end of one. */
const STEP = SAMPLE_RATE / 10;

const known = (heard: Heard | undefined) => DETECTED_LANGUAGES.find((l) => l === heard?.language);

function join(words: readonly Word[]): string {
  return words.map((w, i) => (i === 0 || w.join ? w.text : ` ${w.text}`)).join('');
}

/** One recording. A session hears one language, so with detection each sentence gets its own. */
export class Dictation {
  readonly #recognizer: Recognizer;
  /** The language of the last sentence. */
  #guess: DetectedLanguage;
  #sentence: Sentence;
  /** The sentences before `#sentence`. */
  #said: string[] = [];
  #detected: DetectedLanguage | null = null;

  /** @param language null finds it, starting with `guess`. */
  constructor(recognizer: Recognizer, language: SpeechLanguage | null, guess: DetectedLanguage) {
    this.#recognizer = recognizer;
    this.#guess = guess;
    this.#sentence = new Sentence(recognizer, language, guess);
  }

  /** The end of the text may still change with the next push. */
  push(pcm: Float32Array): SpeechText {
    for (let at = 0; at < pcm.length; at += STEP) {
      const ended = this.#sentence.push(pcm.slice(at, at + STEP));
      this.#detected = this.#sentence.detected ?? this.#detected;
      if (!ended) continue;
      this.#end();
      this.#sentence = new Sentence(this.#recognizer, null, this.#guess);
    }
    return this.#text(this.#sentence.text);
  }

  finish(): SpeechText {
    this.#end();
    return this.#text('');
  }

  close(): void {
    this.#sentence.close();
  }

  #end(): void {
    const { text, detected } = this.#sentence.finish();
    this.#detected = detected ?? this.#detected;
    this.#guess = detected ?? this.#guess;
    if (text) this.#said.push(text);
  }

  #text(current: string): SpeechText {
    return { text: [...this.#said, current].filter(Boolean).join(' '), detected: this.#detected };
  }
}

/** When its language turns out to be another, that one hears it again from its start. */
class Sentence {
  readonly #recognizer: Recognizer;
  readonly #detects: boolean;
  #language: SpeechLanguage;
  #session: number;
  #audio: Float32Array[] = [];
  #samples = 0;
  #check = 0;
  /** Samples before which the next check cannot have enough speech. */
  #checkAt = CHECKS[0].seconds * SAMPLE_RATE;
  #detected: DetectedLanguage | null = null;
  #done: Word[] = [];
  #open: Word[] = [];

  constructor(recognizer: Recognizer, language: SpeechLanguage | null, guess: DetectedLanguage) {
    this.#recognizer = recognizer;
    this.#detects = language === null;
    this.#language = language ?? guess;
    this.#session = recognizer.open(this.#language);
  }

  get text(): string {
    return join([...this.#done, ...this.#open]);
  }

  /** The language the detector was sure of. */
  get detected(): DetectedLanguage | null {
    return this.#detected;
  }

  /** Whether it ended; never with a set language, which needs no new session. */
  push(pcm: Float32Array): boolean {
    this.#samples += pcm.length;
    const events = this.#recognizer.push(this.#session, pcm);
    this.#take(events);
    if (!this.#detects) return false;
    this.#audio.push(pcm);
    this.#look();
    return events.some((e) => e.type === 'eou' && e.p > SENTENCE_ENDS);
  }

  finish(): { text: string; detected: DetectedLanguage | null } {
    if (this.#detects && !this.#detected) this.#lookOnceMore();
    this.#take(this.#recognizer.finish(this.#session));
    this.close();
    return { text: this.text, detected: this.#detected };
  }

  close(): void {
    this.#recognizer.free(this.#session);
    this.#session = 0;
    this.#audio = [];
  }

  #speech(): Float32Array {
    const all = new Float32Array(this.#samples);
    let at = 0;
    for (const part of this.#audio) {
      all.set(part, at);
      at += part.length;
    }
    return this.#recognizer.speechOf(all);
  }

  #look(): void {
    const check = CHECKS[this.#check];
    if (!check || this.#samples < this.#checkAt) return;
    const speech = this.#speech();
    const wanted = check.seconds * SAMPLE_RATE;
    if (speech.length < wanted) {
      this.#checkAt = this.#samples + Math.max(wanted - speech.length, SAMPLE_RATE / 4);
      return;
    }
    this.#check++;
    const [top] = this.#recognizer.languagesOf(speech.subarray(0, wanted));
    const language = known(top);
    if (!top || !language || top.p < check.sure) return;
    if (language !== this.#language && this.#detected && top.p < SURE_TO_MOVE) return;
    this.#detected = language;
    this.#switchTo(language);
  }

  #lookOnceMore(): void {
    const speech = this.#speech();
    const seconds = speech.length / SAMPLE_RATE;
    if (seconds < FINAL.minSeconds || seconds > FINAL.maxSeconds) return;
    const heard = this.#recognizer.languagesOf(speech);
    const [top] = heard;
    if (!top) return;
    if (top.p >= FINAL.sure) {
      const language = known(top);
      if (!language) return;
      this.#detected = language;
      this.#switchTo(language);
      return;
    }
    const likeliest = heard.find((h) => known(h));
    const language = known(likeliest);
    if (language && likeliest && likeliest.p >= FINAL.likeliest) this.#switchTo(language);
  }

  #switchTo(language: SpeechLanguage): void {
    if (language === this.#language) return;
    const session = this.#recognizer.open(language);
    this.#recognizer.free(this.#session);
    this.#session = session;
    this.#language = language;
    this.#done = [];
    this.#open = [];
    for (const part of this.#audio) this.#take(this.#recognizer.push(session, part));
  }

  #take(events: SpeechEvent[]): void {
    for (const event of events) {
      if (event.type === 'partial') this.#open = [...event.open, ...event.tail];
      else if (event.type === 'commit' || event.type === 'replace') {
        this.#done = event.type === 'commit' ? [...this.#done, ...event.words] : event.words;
        this.#open = [];
      }
    }
  }
}
