/** Keeps the computer from going to sleep while any agent works. */
import type { PiHost, PiProcess } from './pi/host.ts';

/**
 * @param block Starts keeping the system awake and returns how to stop (Electron's
 *   `powerSaveBlocker` in the app). At most one is held at a time.
 */
export function keepAwake(host: Pick<PiHost, 'on' | 'processes'>, block: () => () => void): void {
  let release: (() => void) | null = null;
  // A `/compact` of the user's is model work outside a run, so no `agent_start` announces it.
  const compacting = new Set<PiProcess>();
  const update = (): void => {
    const working = host.processes.some((proc) => proc.busy || compacting.has(proc));
    if (working) release ??= block();
    else {
      release?.();
      release = null;
    }
  };
  host.on('status', ({ process }) => {
    if (process.phase === 'exited') compacting.delete(process);
    update();
  });
  host.on('event', ({ process, event }) => {
    if (event.type === 'compaction_start') compacting.add(process);
    else if (event.type === 'compaction_end') compacting.delete(process);
    // A background subagent ends without the status changing.
    else if (event.type !== 'subagent') return;
    update();
  });
}
