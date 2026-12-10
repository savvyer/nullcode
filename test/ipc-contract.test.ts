import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_ENTRY_URL, APP_ORIGIN, CALL_NAMES, callChannel, EVENT_NAMES, IPC } from '../src/shared/ipc.ts';
import { isAppUrl } from '../src/main/security.ts';

test('IPC channel names are unique and namespaced', () => {
  const names = [...Object.values(IPC), ...CALL_NAMES.map(callChannel)];
  assert.equal(new Set(names).size, names.length);
  for (const name of names) assert.match(name, /^nullcode:[a-z-]+$/);
  assert.equal(callChannel('sessions.createNoFolder'), 'nullcode:sessions-create-no-folder');
  assert.equal(new Set(EVENT_NAMES).size, EVENT_NAMES.length);
});

test('the renderer entry URL is on the trusted app origin', () => {
  assert.equal(APP_ORIGIN, 'nullcode://app');
  assert.ok(isAppUrl(APP_ENTRY_URL));
});
