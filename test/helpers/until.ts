/** Polling for state the tests cannot await directly (a scripted server, a session's status). */
import assert from 'node:assert/strict';

export async function until(check: () => boolean | Promise<boolean>, what: string | (() => string)): Promise<void> {
  for (let i = 0; i < 1500 && !(await check()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(await check(), `timed out waiting for ${typeof what === 'function' ? what() : what}`);
}
