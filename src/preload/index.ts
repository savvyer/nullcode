/**
 * Sandboxed preload: exposes the typed `window.nullcode` bridge and nothing else.
 * Bundled to CommonJS; its only runtime import is `electron` (contextBridge, ipcRenderer).
 * It only forwards: names are checked against the declared lists, arguments are validated in main.
 */
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { CallName, EventName } from '../shared/api.ts';
import { CALL_NAMES, callChannel, EVENT_NAMES, IPC, type NullcodeBridge, type ReadyPayload } from '../shared/ipc.ts';

const calls = new Set<string>(CALL_NAMES);
const events = new Set<string>(EVENT_NAMES);

const bridge: NullcodeBridge = {
  ready: (payload: ReadyPayload) => ipcRenderer.send(IPC.ready, payload),
  call: ((name: CallName, arg?: unknown) => {
    if (!calls.has(name)) return Promise.reject(new Error(`unknown call ${String(name)}`));
    return ipcRenderer.invoke(callChannel(name), arg);
  }) as NullcodeBridge['call'],
  on: ((name: EventName, listener: (payload: unknown) => void) => {
    if (!events.has(name)) throw new Error(`unknown event ${String(name)}`);
    const handler = (_event: IpcRendererEvent, message: { name: string; payload: unknown }) => {
      if (message?.name === name) listener(message.payload);
    };
    ipcRenderer.on(IPC.event, handler);
    return () => {
      ipcRenderer.removeListener(IPC.event, handler);
    };
  }) as NullcodeBridge['on'],
};

contextBridge.exposeInMainWorld('nullcode', bridge);
