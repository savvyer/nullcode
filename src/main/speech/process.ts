/**
 * Entry of the speech process: recognition blocks its thread, and the model takes about 300 MB, which
 * go with the process. Started with the folder of the model files (service.ts).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { errorMessage } from '../../shared/errors.ts';
import { Dictation } from './dictation.ts';
import { SpeechEngine } from './engine.ts';
import { SPEECH_FILES, type SpeechReply, type SpeechRequest } from './service.ts';

const dir = process.argv[2] ?? '';
const read = (name: string) => {
  const data = readFileSync(path.join(dir, name));
  return name.endsWith('.gz') ? gunzipSync(data) : data;
};

let engine: SpeechEngine | null = null;
let dictation: Dictation | null = null;

function answer(request: SpeechRequest): SpeechReply['value'] {
  if (request.op === 'start' || request.op === 'cancel') {
    dictation?.close();
    dictation = null;
    if (request.op === 'cancel') return null;
    engine ??= new SpeechEngine({ wasm: read(SPEECH_FILES.wasm), model: read(SPEECH_FILES.model), vad: read(SPEECH_FILES.vad), lid: read(SPEECH_FILES.lid) });
    dictation = new Dictation(engine, request.language, request.guess);
    return null;
  }
  if (!dictation) throw new Error('no recording');
  // A copy: the message's bytes may start anywhere, floats may not.
  if (request.op === 'push') return dictation.push(new Float32Array(request.audio.slice().buffer));
  const text = dictation.finish();
  dictation = null;
  return text;
}

process.parentPort.on('message', ({ data }: { data: SpeechRequest }) => {
  let reply: SpeechReply;
  try {
    reply = { id: data.id, value: answer(data) };
  } catch (error) {
    reply = { id: data.id, value: null, error: errorMessage(error) };
  }
  process.parentPort.postMessage(reply);
});
