/**
 * Messages to the top-level session from work that ended in the background (pi-package/extensions/wake.ts).
 * Emptying pi's queue (`clear_queue`) drops them without a trace, so the main process calls
 * `/nc-wake <nonce> <WakeMode>` around it: `hold` before, then `wake` or `note`.
 */
export const WAKE_COMMAND = 'nc-wake';
/** `hold`: pi's queue is about to be emptied. `wake`, `note`: queue the messages again; only `wake` starts a turn when the session is idle. */
export const WAKE_MODES = ['hold', 'wake', 'note'] as const;
export type WakeMode = (typeof WAKE_MODES)[number];
