import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IDLE_STOP_MS, idleExpired, MAX_IDLE_WAIT_MS, nextIdleCheck } from '../src/main/sessions/idle.ts';

const MIN = 60_000;

test('idle processes stop exactly when the timeout passes; busy ones never', () => {
  let now = 0;
  const a = { name: 'a', lastActive: now, busy: false };
  const b = { name: 'b', lastActive: now, busy: true };
  const timeout = IDLE_STOP_MS;
  assert.equal(timeout, 15 * MIN);
  now += 15 * MIN - 1;
  assert.deepEqual(idleExpired([a, b], now, timeout), []);
  now += 1;
  assert.deepEqual(idleExpired([a, b], now, timeout).map((c) => c.name), ['a']);
  now += 24 * 60 * MIN;
  assert.deepEqual(idleExpired([a, b], now, timeout).map((c) => c.name), ['a'], 'a running turn is never stopped');
  a.lastActive = now;
  assert.deepEqual(idleExpired([a], now + 5 * MIN, timeout), [], 'activity restarts the countdown');
});

test('the next check is the earliest expiry, capped', () => {
  assert.equal(nextIdleCheck([], 0, 5 * MIN), null, 'no processes, no timer');
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }], 0, 5 * MIN), MAX_IDLE_WAIT_MS);
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }, { lastActive: 0, busy: false }], 5 * MIN - 1000, 5 * MIN), 1000);
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }], 99 * MIN, 5 * MIN), 0, 'overdue: check now');
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: true }], 99 * MIN, 5 * MIN), MAX_IDLE_WAIT_MS, 'busy: poll until it settles');
});
