/**
 * Entry of the speech process: recognition blocks its thread, and the model takes about 300 MB, which
 * go with the process. Started with the folder of the model files (service.ts).
 */
import { errorMessage } from '../../shared/errors.ts';
import { Dictation } from './dictation.ts';
import { loadEngine, type SpeechEngine } from './engine.ts';
import type { SpeechReply, SpeechRequest } from './service.ts';

const dir = process.argv[2] ?? '';

let engine: SpeechEngine | null = null;
let dictation: Dictation | null = null;

function answer(request: SpeechRequest): SpeechReply['value'] {
  if (request.op === 'start' || request.op === 'cancel') {
    dictation?.close();
    dictation = null;
    if (request.op === 'cancel') return null;
    engine ??= loadEngine(dir);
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
    // After a crash inside the WebAssembly its memory cannot be trusted: the next recording loads it anew.
    engine = null;
    dictation = null;
    reply = { id: data.id, value: null, error: errorMessage(error) };
  }
  process.parentPort.postMessage(reply);
});
