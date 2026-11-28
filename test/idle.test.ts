/** Idle policy of pi processes with a fake clock, and the idle timeout setting. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHandlers, dispatch } from '../src/main/api.ts';
import { idleExpired, idleTimeoutMs, MAX_IDLE_WAIT_MS, nextIdleCheck } from '../src/main/sessions/idle.ts';
import { DEFAULT_IDLE_STOP_MINUTES } from '../src/shared/api.ts';
import { AppSettingsStore } from '../src/main/settings.ts';

const MIN = 60_000;

test('idle processes stop exactly when the timeout passes; busy ones never', () => {
  let now = 0;
  const a = { name: 'a', lastActive: now, busy: false };
  const b = { name: 'b', lastActive: now, busy: true };
  const timeout = idleTimeoutMs(15);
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

test('"never" disables the policy; the next check is the earliest expiry, capped', () => {
  assert.equal(idleTimeoutMs(0), null);
  assert.deepEqual(idleExpired([{ lastActive: 0, busy: false }], 1e12, null), []);
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }], 0, null), null);
  assert.equal(nextIdleCheck([], 0, 5 * MIN), null, 'no processes, no timer');
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }], 0, 5 * MIN), MAX_IDLE_WAIT_MS);
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }, { lastActive: 0, busy: false }], 5 * MIN - 1000, 5 * MIN), 1000);
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: false }], 99 * MIN, 5 * MIN), 0, 'overdue: check now');
  assert.equal(nextIdleCheck([{ lastActive: 0, busy: true }], 99 * MIN, 5 * MIN), MAX_IDLE_WAIT_MS, 'busy: poll until it settles');
});

test('the idle timeout setting: default 15, only the offered choices, persisted', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'nullcode-idle-'));
  try {
    const file = path.join(tmp, 'settings.json');
    const store = new AppSettingsStore(file, 'ru');
    await store.load();
    assert.equal(store.get().idleStopMinutes, DEFAULT_IDLE_STOP_MINUTES);
    assert.equal(DEFAULT_IDLE_STOP_MINUTES, 15);
    const changes: string[][] = [];
    store.on('changed', ({ parts }) => changes.push(parts));
    const handlers = createHandlers({ settings: store } as never);
    for (const bad of [7, '15', -1, 1.5, null]) {
      const r = await dispatch(handlers['settings.set'], { idleStopMinutes: bad });
      assert.equal(!r.ok && r.error.code, 'invalid-argument', String(bad));
    }
    const never = await dispatch(handlers['settings.set'], { idleStopMinutes: 0 });
    assert.equal(never.ok && never.value.idleStopMinutes, 0);
    assert.deepEqual(changes, [['idleStopMinutes']], 'a changed timeout is announced (the session service re-arms its timer)');
    const reloaded = new AppSettingsStore(file, 'ru');
    await reloaded.load();
    assert.equal(reloaded.get().idleStopMinutes, 0);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).idleStopMinutes, 0);
    await writeFile(file, JSON.stringify({ idleStopMinutes: 42 }));
    const sanitized = new AppSettingsStore(file, 'ru');
    await sanitized.load();
    assert.equal(sanitized.get().idleStopMinutes, 15, 'a hand-edited invalid value falls back to the default');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
