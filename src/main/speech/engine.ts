/**
 * tinyasr's WebAssembly build (its C API: include/tinyasr.h and tinylid.h at the commit pinned in
 * scripts/fetch-tools.mjs). Every call is synchronous and takes a while, so only the speech process
 * (process.ts) and tests load this.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { DETECTED_LANGUAGES, SAMPLE_RATE, type SpeechLanguage } from '../../shared/speech.ts';
import type { Heard, Recognizer, SpeechEvent } from './dictation.ts';

interface SpeechFiles {
  wasm: Uint8Array;
  /** The recognizer (.tzf), Silero VAD (.onnx) and the language detector (tinylid.bin), all uncompressed. */
  model: Uint8Array;
  vad: Uint8Array;
  lid: Uint8Array;
}

/** Node has it; its type is in TypeScript's DOM library alone. */
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports: Record<string, Record<string, () => number>>) => { exports: object };
};

interface Exports {
  memory: { readonly buffer: ArrayBuffer };
  tinyasr_alloc(n: number): number;
  tinyasr_dealloc(p: number, n: number): void;
  tinyasr_clock(): number;
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number;
  tinyasr_session_new(m: number, lang: number, clock: number, beam: number, lowCpu: number, err: number, errLen: number): number;
  tinyasr_session_push(s: number, pcm: number, n: number): number;
  tinyasr_session_finish(s: number): number;
  tinyasr_session_free(s: number): void;
  tinylid_load(p: number, n: number): number;
  tinylid_set_vad(m: number, p: number, n: number): number;
  tinylid_speech(m: number, pcm: number, n: number, out: number): bigint;
  tinylid_num_languages(m: number): number;
  tinylid_language(m: number, i: number): number;
  tinylid_predict(m: number, pcm: number, n: number, rate: number, exact: number, probs: number): number;
  tinylid_restrict(m: number, probs: number, langs: number, out: number): number;
}

const ERR_LEN = 512;
/** Greedy, as tinyasr's own web page: beam search can return nothing for long fast speech (dkaraush/tinyasr#91). */
const BEAM = 1;

export class SpeechEngine implements Recognizer {
  readonly #x: Exports;
  readonly #models: number;
  readonly #lid: number;
  /** The detector's languages, in the order of its probabilities. */
  readonly #codes: string[];

  constructor(files: SpeechFiles) {
    const module = new WebAssembly.Module(files.wasm);
    this.#x = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } }).exports as Exports;
    const x = this.#x;
    this.#models = this.#with(files.model, (asr, asrLen) => this.#with(files.vad, (vad, vadLen) => this.#orThrow((err) => x.tinyasr_load(asr, asrLen, vad, vadLen, err, ERR_LEN))));
    this.#lid = this.#with(files.lid, (p, n) => x.tinylid_load(p, n));
    if (!this.#lid) throw new Error('tinylid: not a valid model');
    if (this.#with(files.vad, (p, n) => x.tinylid_set_vad(this.#lid, p, n)) !== 0) throw new Error('tinylid: not a valid VAD');
    this.#codes = Array.from({ length: x.tinylid_num_languages(this.#lid) }, (_, i) => this.#string(x.tinylid_language(this.#lid, i)));
  }

  speechOf(pcm: Float32Array): Float32Array {
    return this.#withPcm(pcm, (p, n) => this.#with(new Uint8Array(n * 4), (out) => {
      const length = Number(this.#x.tinylid_speech(this.#lid, p, n, out));
      return new Float32Array(this.#x.memory.buffer, out, Math.max(0, length)).slice();
    }));
  }

  languagesOf(speech: Float32Array): Heard[] {
    return this.#withPcm(speech, (p, n) => this.#with(new Uint8Array(this.#codes.length * 4), (out) => {
      if (this.#x.tinylid_predict(this.#lid, p, n, SAMPLE_RATE, 0, out) !== 0) return [];
      // A close language counts as the listed one: Ukrainian as Russian.
      this.#with(cString(DETECTED_LANGUAGES.join()), (langs) => this.#x.tinylid_restrict(this.#lid, out, langs, out));
      const probs = new Float32Array(this.#x.memory.buffer, out, this.#codes.length);
      return this.#codes.map((language, i) => ({ language, p: probs[i] ?? 0 })).sort((a, b) => b.p - a.p);
    }));
  }

  open(language: SpeechLanguage): number {
    return this.#with(cString(language), (lang) => this.#orThrow((err) => this.#x.tinyasr_session_new(this.#models, lang, this.#x.tinyasr_clock(), BEAM, 0, err, ERR_LEN)));
  }

  push(session: number, pcm: Float32Array): SpeechEvent[] {
    return this.#withPcm(pcm, (p, n) => this.#events(this.#x.tinyasr_session_push(session, p, n)));
  }

  finish(session: number): SpeechEvent[] {
    return this.#events(this.#x.tinyasr_session_finish(session));
  }

  free(session: number): void {
    this.#x.tinyasr_session_free(session);
  }

  #events(p: number): SpeechEvent[] {
    return p ? JSON.parse(this.#string(p)) as SpeechEvent[] : [];
  }

  /** Read anew each time: growing the memory detaches the old buffer. */
  #bytes(): Uint8Array<ArrayBuffer> {
    return new Uint8Array(this.#x.memory.buffer);
  }

  #string(p: number): string {
    const bytes = this.#bytes();
    return new TextDecoder().decode(bytes.subarray(p, bytes.indexOf(0, p)));
  }

  #with<T>(data: Uint8Array, use: (p: number, n: number) => T): T {
    const p = this.#x.tinyasr_alloc(data.length);
    if (!p) throw new Error('tinyasr: out of memory');
    this.#bytes().set(data, p);
    try {
      return use(p, data.length);
    } finally {
      this.#x.tinyasr_dealloc(p, data.length);
    }
  }

  #withPcm<T>(pcm: Float32Array, use: (p: number, n: number) => T): T {
    return this.#with(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength), (p) => use(p, pcm.length));
  }

  #orThrow(make: (err: number) => number): number {
    return this.#with(new Uint8Array(ERR_LEN), (err) => {
      const p = make(err);
      if (!p) throw new Error(`tinyasr: ${this.#string(err) || 'failed'}`);
      return p;
    });
  }
}

const cString = (text: string) => new TextEncoder().encode(`${text}\0`);

/** @param dir `resources/speech/`, with the files as scripts/fetch-tools.mjs names them. */
export function loadEngine(dir: string): SpeechEngine {
  const read = (name: string) => readFileSync(path.join(dir, name));
  const unpack = (name: string) => gunzipSync(read(`${name}.gz`));
  return new SpeechEngine({ wasm: read('tinyasr-relaxed.wasm'), model: unpack('en-ru-uk.tzf'), vad: unpack('silero_vad.onnx'), lid: unpack('tinylid.bin') });
}
