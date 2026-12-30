import { SAMPLE_RATE, type MicrophoneChoice } from '../shared/speech.ts';

export interface Microphone { close(): void }

/** Two seconds that quiet from an open microphone are no sound at all. */
const SILENCE = { seconds: 2, peak: 0.001 };

/**
 * Opens a microphone. The model was trained on unprocessed audio, but some devices only
 * give sound with the browser's processing: after silence it is opened once more that way.
 * @param deviceId null: the system's default. A missing one rejects with `OverconstrainedError`.
 * @param onAudio Gets `SAMPLE_RATE` mono pieces of 40 ms.
 * @param onProblem `SilentError`: no sound so far, though it stays open. Any other: it is gone.
 */
export async function openMicrophone(deviceId: string | null, onAudio: (piece: Float32Array) => void, onProblem: (error: unknown) => void): Promise<Microphone> {
  let closed = false;
  let current: Microphone;
  const listen = (raw: boolean) => {
    /** Samples it may still stay silent. */
    let left = SILENCE.seconds * SAMPLE_RATE;
    return (piece: Float32Array) => {
      if (closed) return;
      onAudio(piece);
      if (left <= 0) return;
      left = piece.some((v) => Math.abs(v) >= SILENCE.peak) ? -1 : Math.max(0, left - piece.length);
      if (left !== 0) return;
      if (!raw) return onProblem(new DOMException('the microphone is silent', 'SilentError'));
      current.close();
      capture(deviceId, false, listen(false), onProblem).then((next) => {
        if (closed) next.close();
        else current = next;
      }, onProblem);
    };
  };
  current = await capture(deviceId, true, listen(true), onProblem);
  return {
    close() {
      closed = true;
      current.close();
    },
  };
}

async function capture(deviceId: string | null, raw: boolean, onPiece: (piece: Float32Array) => void, onProblem: (error: unknown) => void): Promise<Microphone> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { ...(deviceId !== null && { deviceId: { exact: deviceId } }), ...(raw && { echoCancellation: false, noiseSuppression: false, autoGainControl: false }) },
  });
  // At the device's own rate: a context at another one gives silence with some devices.
  const context = new AudioContext();
  // Not sent for a track that was stopped here.
  for (const track of stream.getTracks()) track.addEventListener('ended', () => onProblem(new DOMException('the microphone is gone', 'DisconnectedError')));
  const close = () => {
    for (const track of stream.getTracks()) track.stop();
    void context.close();
  };
  try {
    await context.audioWorklet.addModule('./microphone.js');
    const node = new AudioWorkletNode(context, 'microphone', { numberOfOutputs: 0 });
    node.port.onmessage = (e: MessageEvent<Float32Array>) => onPiece(e.data);
    context.createMediaStreamSource(stream).connect(node);
    await context.resume();
  } catch (error) {
    close();
    throw error;
  }
  return { close };
}

/** The microphones by name, without Chromium's own entries for the system's choice. */
export async function listMicrophones(): Promise<MicrophoneChoice[]> {
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices.filter((d) => d.kind === 'audioinput' && !['', 'default', 'communications'].includes(d.deviceId)).map((d) => ({ id: d.deviceId, name: d.label }));
}
