import { PassThrough, Readable } from 'node:stream';

/**
 * Makes `target.stdin` a stream fed through the returned function: a chunk, or `null` for the end.
 * Electron on Windows (lib/common/init.ts) fixes `process.stdin` as a non-configurable getter of a
 * Readable that has already ended; that stream is restarted in place (`Readable.call`, Node's
 * documented way to initialize a Readable on an existing object). Elsewhere it is replaced.
 */
export function feedStdin(target: { readonly stdin: unknown }): (chunk: string | null) => void {
  if (Object.getOwnPropertyDescriptor(target, 'stdin')?.configurable === false) {
    const stream = target.stdin as Readable;
    Readable.call(stream, { read() {} });
    return (chunk) => { stream.push(chunk); };
  }
  const input = new PassThrough();
  Object.defineProperty(target, 'stdin', { value: input, configurable: true, enumerable: true });
  return (chunk) => {
    if (chunk === null) input.end();
    else input.write(chunk);
  };
}
