/**
 * pi separates stdout records with LF only. Node `readline` must not be used: it also splits on
 * U+2028/U+2029, which may appear inside JSON strings.
 */
import { StringDecoder } from 'node:string_decoder';

export class LineDecoder {
  #decoder = new StringDecoder('utf8');
  #buffer = '';
  /** Index in `#buffer` up to which no LF exists, so long lines are not rescanned per chunk. */
  #scanned = 0;
  readonly #maxLineBytes: number;

  /**
   * @param maxLineBytes A longer line throws from `push`: pi never writes lines this large, and
   *   the bound keeps a runaway child from exhausting memory.
   */
  constructor(maxLineBytes = 512 * 1024 * 1024) {
    this.#maxLineBytes = maxLineBytes;
  }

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

  /** @returns The unterminated rest at end of stream. */
  end(): string {
    const rest = this.#buffer + this.#decoder.end();
    this.#buffer = '';
    this.#scanned = 0;
    return rest;
  }
}
