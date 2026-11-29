/** Polling for state the tests cannot await directly (a scripted server, a session's status). */
import assert from 'node:assert/strict';

/**
 * Waits until a condition holds: every 20 ms, for up to 30 s.
 * @param check The condition.
 * @param what What is awaited, for the failure message.
 */
export async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 1500 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(check(), `timed out waiting for ${what}`);
}
