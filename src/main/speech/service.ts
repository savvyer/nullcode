import { AppFailure } from '../../shared/errors.ts';
import type { DetectedLanguage, SpeechLanguage, SpeechLanguageChoice, SpeechText } from '../../shared/speech.ts';

/** In `resources/speech/` (scripts/fetch-tools.mjs). */
export const SPEECH_FILES = { wasm: 'tinyasr-relaxed.wasm', model: 'en-ru-uk.tzf.gz', vad: 'silero_vad.onnx.gz', lid: 'tinylid.bin.gz' } as const;

type Op =
  | { op: 'start'; language: SpeechLanguage | null; guess: DetectedLanguage }
  | { op: 'push'; audio: Uint8Array }
  | { op: 'finish' }
  | { op: 'cancel' };
export type SpeechRequest = Op & { id: number };
export interface SpeechReply { id: number; value: SpeechText | null; error?: string }

export interface SpeechChild {
  send(request: SpeechRequest): void;
  kill(): void;
  onReply(listener: (reply: SpeechReply) => void): void;
  onExit(listener: () => void): void;
}

export interface SpeechDeps {
  /** null: the model files are missing. */
  launch: (() => SpeechChild) | null;
  language: () => SpeechLanguageChoice;
  /** How long the process outlives its last use. */
  idleMs?: number;
}

interface Running {
  child: SpeechChild;
  waiting: Map<number, { resolve: (value: SpeechText | null) => void; reject: (error: Error) => void }>;
}

/** Speech to text for the composer, one recording at a time; a new one drops the last. */
export class SpeechService {
  readonly #d: SpeechDeps;
  #running: Running | null = null;
  #idle: NodeJS.Timeout | undefined;
  #seq = 0;

  constructor(deps: SpeechDeps) {
    this.#d = deps;
  }

  async start(guess: DetectedLanguage): Promise<void> {
    const choice = this.#d.language();
    this.#running ??= this.#launch();
    await this.#ask({ op: 'start', language: choice === 'auto' ? null : choice, guess });
  }

  async push(audio: Uint8Array): Promise<SpeechText> {
    return this.#text({ op: 'push', audio });
  }

  async finish(): Promise<SpeechText> {
    return this.#text({ op: 'finish' });
  }

  async cancel(): Promise<void> {
    if (this.#running) await this.#ask({ op: 'cancel' });
  }

  shutdown(): void {
    clearTimeout(this.#idle);
    this.#running?.child.kill();
  }

  async #text(op: Op): Promise<SpeechText> {
    const value = await this.#ask(op);
    if (!value) throw new Error('the speech process answered without a text');
    return value;
  }

  #launch(): Running {
    if (!this.#d.launch) throw new AppFailure('tool-missing', 'the speech model is missing (pnpm fetch-tools)');
    const running: Running = { child: this.#d.launch(), waiting: new Map() };
    running.child.onReply(({ id, value, error }) => {
      const call = running.waiting.get(id);
      running.waiting.delete(id);
      if (error === undefined) call?.resolve(value);
      else call?.reject(new Error(error));
    });
    running.child.onExit(() => {
      if (this.#running === running) this.#running = null;
      for (const call of running.waiting.values()) call.reject(new Error('the speech process exited'));
      running.waiting.clear();
    });
    return running;
  }

  #ask(op: Op): Promise<SpeechText | null> {
    const running = this.#running;
    if (!running) throw new AppFailure('not-found', 'no recording');
    clearTimeout(this.#idle);
    this.#idle = setTimeout(() => {
      // Forgotten at once: a recording that starts before the exit gets a process of its own.
      if (this.#running === running) this.#running = null;
      running.child.kill();
    }, this.#d.idleMs ?? 5 * 60_000).unref();
    const id = ++this.#seq;
    return new Promise((resolve, reject) => {
      running.waiting.set(id, { resolve, reject });
      running.child.send({ ...op, id });
    });
  }
}
