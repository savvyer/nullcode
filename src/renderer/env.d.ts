import type { NullcodeBridge } from '../shared/ipc.ts';

declare global {
  interface Window {
    /** Bridge exposed by src/preload; the renderer's only way to reach the main process. */
    readonly nullcode: NullcodeBridge;
  }
}
