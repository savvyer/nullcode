/**
 * JSON-lines framing for pi's stdout. pi separates records with LF only; U+2028/U+2029 may appear
 * inside JSON strings, so Node `readline` must not be used (src/main/pi/pi-rpc.md §2).
 */
import { StringDecoder } from 'node:string_decoder';

/** Splits a byte stream into lines; tolerant of chunks that end mid-line or mid-character. */
export class LineDecoder {
  #decoder = new StringDecoder('utf8');
  #buffer = '';
  /** Index in `#buffer` up to which no LF exists, so long lines are not rescanned per chunk. */
  #scanned = 0;
  readonly #maxLineBytes: number;

  /**
   * @param maxLineBytes Upper bound for one line; a longer line throws from `push` (pi never
   *   writes lines this large; the bound keeps a runaway child from exhausting memory).
   */
  constructor(maxLineBytes = 512 * 1024 * 1024) {
    this.#maxLineBytes = maxLineBytes;
  }

  /**
   * Adds a chunk and returns the complete lines it finished (without the LF; a trailing CR is removed).
   * @param chunk Raw bytes or already-decoded text.
   * @returns Complete lines, possibly empty strings for blank lines.
   */
  push(chunk: Buffer | string): string[] {
    this.#buffer += typeof chunk === 'string' ? chunk : this.#decoder.write(chunk);
    const lines: string[] = [];
    let start = 0;
    let newline = this.#buffer.indexOf('\n', this.#scanned);
    while (newline >= 0) {
      let line = this.#buffer.slice(start, newline);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      lines.push(line);
      start = newline + 1;
      newline = this.#buffer.indexOf('\n', start);
    }
    if (start > 0) this.#buffer = this.#buffer.slice(start);
    this.#scanned = this.#buffer.length;
    if (this.#buffer.length > this.#maxLineBytes) {
      this.#buffer = '';
      this.#scanned = 0;
      throw new Error(`line longer than ${this.#maxLineBytes} bytes`);
    }
    return lines;
  }

  /**
   * Returns the unterminated rest at end of stream (empty when the stream ended with LF).
   * @returns The last partial line.
   */
  end(): string {
    const rest = this.#buffer + this.#decoder.end();
    this.#buffer = '';
    this.#scanned = 0;
    return rest;
  }
}
