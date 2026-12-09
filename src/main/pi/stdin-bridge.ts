/**
 * Entry of pi's utility process (src/main/pi/utility.ts), run as `<this> <pi entry> <pi args...>`.
 * A utility process has no stdin, and pi's RPC mode reads its commands only from `process.stdin`
 * (pi 1.8.0 `runRpcMode`), so this puts a stream there and feeds it the parent's messages: a
 * string is a chunk of input, `null` is the end of input, after which pi shuts down as on stdin EOF.
 * pi's stdout and stderr are the process's own, piped to the main process as usual.
 */
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';

// Removed from argv so pi sees `<exe> <script> <its args>`, as when Node runs it directly.
const [entry] = process.argv.splice(2, 1);
if (!entry) throw new Error('stdin-bridge: no pi entry given');
const input = new PassThrough();
Object.defineProperty(process, 'stdin', { value: input, configurable: true, enumerable: true });
process.parentPort.on('message', ({ data }: { data: unknown }) => {
  if (data === null) input.end();
  else if (typeof data === 'string') input.write(data);
});
await import(pathToFileURL(entry).href);
