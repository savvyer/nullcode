import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { feedStdin } from '../src/main/pi/stdin-input.ts';

/** Reads what a stdin consumer like pi's RPC mode sees: the data, until the end. */
async function consume(stream: Readable): Promise<string> {
  let text = '';
  stream.on('data', (chunk: Buffer) => { text += chunk.toString('utf8'); });
  await once(stream, 'end');
  return text;
}

test('a replaceable stdin is replaced with a fed stream', async () => {
  const target = Object.defineProperty({}, 'stdin', { configurable: true, enumerable: true, get: () => Readable.from([]) }) as { stdin: Readable };
  const feed = feedStdin(target);
  const read = consume(target.stdin);
  feed('{"id":"1"}\n');
  feed('{"id":"2"}\n');
  feed(null);
  assert.equal(await read, '{"id":"1"}\n{"id":"2"}\n');
});

test("Electron's fixed, already ended stdin on Windows is restarted in place and fed", async () => {
  // As lib/common/init.ts of Electron 45 sets it up on Windows.
  const ended = new Readable();
  ended.push(null);
  const target = Object.defineProperty({}, 'stdin', { configurable: false, enumerable: true, get: () => ended }) as { stdin: Readable };
  const feed = feedStdin(target);
  assert.equal(target.stdin, ended);
  const read = consume(target.stdin);
  feed('{"id":"1"}\n');
  await new Promise((resolve) => setTimeout(resolve, 5));
  feed('{"id":"2"}\n');
  feed(null);
  assert.equal(await read, '{"id":"1"}\n{"id":"2"}\n');
});
