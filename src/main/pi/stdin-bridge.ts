/**
 * Entry of pi's utility process (src/main/pi/utility.ts), run as `<this> <pi entry> <pi args...>`.
 * A utility process has no stdin, and pi's RPC mode reads its commands only from `process.stdin`
 * (pi 1.10.0 `runRpcMode`), so the parent's messages are fed into it: a string is a chunk of input,
 * `null` is the end of input, after which pi shuts down as on stdin EOF. pi's stdout and stderr are
 * the process's own, piped to the main process as usual.
 */
import { pathToFileURL } from 'node:url';
import { feedStdin } from './stdin-input.ts';

// Removed from argv so pi sees `<exe> <script> <its args>`, as when Node runs it directly.
const [entry] = process.argv.splice(2, 1);
if (!entry) throw new Error('stdin-bridge: no pi entry given');
const feed = feedStdin(process);
process.parentPort.on('message', ({ data }: { data: unknown }) => {
  if (data === null || typeof data === 'string') feed(data);
});
await import(pathToFileURL(entry).href);
