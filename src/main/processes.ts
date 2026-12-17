/**
 * Main-process side of background processes (protocol in src/shared/processes.ts). They live in the
 * session's pi process: a session without one has none, and stopping one there fails `not-found`.
 */
import { open } from 'node:fs/promises';
import path from 'node:path';
import { AppFailure } from '../shared/errors.ts';
import { parseExtensionReply } from '../shared/extension-rpc.ts';
import { LIST_COMMAND, MAX_OUTPUT_READ, STOP_COMMAND, type ListReply, type ProcessOutput, type ProcessSnapshot, type StopReply } from '../shared/processes.ts';
import { isProcessLog } from './fs-util.ts';
import { hostProcess, type PiProcess } from './pi/host.ts';
import { unwrap } from './sessions/service.ts';

/** Bytes of a UTF-8 character still to come at the end of `bytes`: they wait for the next read. */
export function incompleteTail(bytes: Uint8Array): number {
  for (let back = 1; back <= Math.min(3, bytes.length); back++) {
    const byte = bytes[bytes.length - back]!;
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? back : 0;
  }
  return 0;
}

/**
 * Reads a log from byte `from`; when more than `MAX_OUTPUT_READ` waits, only its end, from a line start.
 * @returns Empty text at the end of the file; a missing file reads as empty.
 */
export async function readLog(file: string, from: number): Promise<ProcessOutput> {
  let handle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: '', from: 0, next: 0 };
    throw error;
  }
  try {
    const size = (await handle.stat()).size;
    // A log is only appended to; a smaller one is another file under the same name.
    let start = from > size ? 0 : from;
    const skipped = size - start > MAX_OUTPUT_READ;
    if (skipped) start = size - MAX_OUTPUT_READ;
    const bytes = Buffer.alloc(size - start);
    await handle.read(bytes, 0, bytes.length, start);
    let body: Uint8Array = bytes;
    if (skipped) {
      const newline = bytes.indexOf(0x0a);
      if (newline >= 0) {
        body = bytes.subarray(newline + 1);
        start += newline + 1;
      }
    }
    const whole = body.length - incompleteTail(body);
    return { text: Buffer.from(body.buffer, body.byteOffset, whole).toString('utf8'), from: start, next: start + whole };
  } finally {
    await handle.close();
  }
}

export class ProcessService {
  readonly #roots: () => string[];
  readonly #processOf: (sessionId: string) => PiProcess | undefined;

  /**
   * @param roots The sessions folders; logs are `<root>/<session id>/processes/*.log`.
   * @param processOf The session's running process, if any (never starts one).
   */
  constructor(roots: () => string[], processOf: (sessionId: string) => PiProcess | undefined) {
    this.#roots = roots;
    this.#processOf = processOf;
  }

  async list(sessionId: string): Promise<ProcessSnapshot[]> {
    const proc = this.#processOf(sessionId);
    if (!proc) return [];
    const reply = parseExtensionReply<ListReply, never>(unwrap(await proc.callExtension(`/${LIST_COMMAND}`)), {}, 'process');
    return reply.processes.map(hostProcess);
  }

  async stop(sessionId: string, id: string): Promise<ProcessSnapshot> {
    const proc = this.#processOf(sessionId);
    if (!proc) throw new AppFailure('not-found', 'the session is not running, so neither are its processes');
    const reply = parseExtensionReply<Extract<StopReply, { ok: true }>, 'not-found'>(unwrap(await proc.callExtension(`/${STOP_COMMAND}`, [id])), { 'not-found': 'not-found' }, 'process');
    return hostProcess(reply.snapshot);
  }

  /** The log of a process from byte `from`; any other path is refused. */
  output(file: string, from: number): Promise<ProcessOutput> {
    if (!this.#roots().some((root) => isProcessLog(root, file))) throw new AppFailure('invalid-argument', 'not the log of a background process');
    return readLog(path.resolve(file), from);
  }
}
