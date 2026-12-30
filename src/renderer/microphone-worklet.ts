/** Runs on the audio thread, so it must stay self-contained: turns the microphone's sound into `SAMPLE_RATE` mono pieces. */
import { SAMPLE_RATE } from '../shared/speech.ts';

/* Globals of an audio worklet, which TypeScript's DOM library lacks. */
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: new () => object): void;
declare class AudioWorkletProcessor { readonly port: MessagePort; }

/** 40 ms. */
const PIECE = SAMPLE_RATE / 25;

/** Linear interpolation; a rate of twice the wanted one or more is averaged over 3 samples first, against aliasing. */
class Microphone extends AudioWorkletProcessor {
  readonly #step = sampleRate / SAMPLE_RATE;
  /** Where the next sample is taken, relative to the block: below 0 it lies between the last block and this one. */
  #at = 0;
  #lastRaw = 0;
  #last = 0;
  #piece = new Float32Array(PIECE);
  #filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const raw = inputs[0]?.[0];
    if (!raw?.length) return true;
    const n = raw.length;
    const smooth = this.#step < 2 ? raw : raw.map((v, i) => ((i > 0 ? raw[i - 1]! : this.#lastRaw) + v + (raw[i + 1] ?? v)) / 3);
    let at = this.#at;
    for (; at < n - 1; at += this.#step) {
      const i = Math.floor(at);
      const from = i < 0 ? this.#last : smooth[i]!;
      this.#put(from + (smooth[i + 1]! - from) * (at - i));
    }
    this.#at = at - n;
    this.#lastRaw = raw[n - 1]!;
    this.#last = smooth[n - 1]!;
    return true;
  }

  #put(sample: number): void {
    this.#piece[this.#filled++] = sample;
    if (this.#filled < PIECE) return;
    this.port.postMessage(this.#piece, [this.#piece.buffer]);
    this.#piece = new Float32Array(PIECE);
    this.#filled = 0;
  }
}

registerProcessor('microphone', Microphone);
