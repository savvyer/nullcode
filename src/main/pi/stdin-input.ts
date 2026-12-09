import { Readable } from 'node:stream';

/**
 * Makes `target.stdin` a stream fed through the returned function: a chunk, or `null` for the end.
 * Electron on Windows (lib/common/init.ts) fixes `process.stdin` as a non-configurable getter of a
 * Readable that has already ended; that stream is restarted in place (`Readable.call`, Node's
 * documented way to initialize a Readable on an existing object). Elsewhere it is replaced.
 */
export function feedStdin(target: { readonly stdin: unknown }): (chunk: string | null) => void {
  let stream: Readable;
  if (Object.getOwnPropertyDescriptor(target, 'stdin')?.configurable === false) {
    stream = target.stdin as Readable;
    Readable.call(stream, { read() {} });
  } else {
    stream = new Readable({ read() {} });
    Object.defineProperty(target, 'stdin', { value: stream, configurable: true, enumerable: true });
  }
  return (chunk) => { stream.push(chunk); };
}
