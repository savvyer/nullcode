/** Keeps the computer from going to sleep while any agent works. */
import type { PiHost } from './pi/host.ts';

/**
 * @param block Starts keeping the system awake and returns how to stop (Electron's
 *   `powerSaveBlocker` in the app). At most one is held at a time.
 */
export function keepAwake(host: Pick<PiHost, 'on' | 'processes'>, block: () => () => void): void {
  let release: (() => void) | null = null;
  host.on('status', () => {
    if (host.processes.some((proc) => proc.busy || proc.compacting)) release ??= block();
    else {
      release?.();
      release = null;
    }
  });
}
