import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inOpeningOrder } from '../src/renderer/logic/tab-order.ts';

test('tabs stay in the order they were opened in; a reopened one goes to the end', () => {
  let known: string[] = [];
  const open = (...keys: string[]) => (known = inOpeningOrder(known, keys.map((key) => ({ key }))).map((t) => t.key));
  assert.deepEqual(open('page1'), ['page1']);
  // The sidebar always lists Changes first; it was opened second.
  assert.deepEqual(open('diff', 'page1'), ['page1', 'diff']);
  assert.deepEqual(open('diff', 'page1', 'page2'), ['page1', 'diff', 'page2']);
  assert.deepEqual(open('page1', 'page2'), ['page1', 'page2']);
  assert.deepEqual(open('diff', 'page1', 'page2'), ['page1', 'page2', 'diff']);
});
