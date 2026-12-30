import { utilityProcess } from 'electron';
import type { SpeechChild } from './service.ts';

/** @param entry The built process.ts. */
export function launchSpeech(entry: string, dir: string): SpeechChild {
  // Messages sent before the process runs are kept for it.
  const child = utilityProcess.fork(entry, [dir], { stdio: 'inherit', serviceName: 'speech' });
  return {
    send: (request) => child.postMessage(request),
    kill: () => { child.kill(); },
    onReply: (listener) => { child.on('message', listener); },
    onExit: (listener) => { child.once('exit', listener); },
  };
}
