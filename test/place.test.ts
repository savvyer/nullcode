import assert from 'node:assert/strict';
import { test } from 'node:test';
import { place } from '../src/renderer/logic/place.ts';

const view = { width: 1000, height: 800 };
const button = (top: number, left = 300) => ({ left, right: left + 80, top, bottom: top + 28 });

test('a popover opens below its button, and above it at the bottom of the window', () => {
  assert.deepEqual(place(button(100), { width: 180, height: 70 }, view), { left: 300, top: 134, maxHeight: 658 });
  assert.deepEqual(place(button(760), { width: 180, height: 70 }, view), { left: 300, bottom: 46, maxHeight: 746 });
});

test('a popover taller than both sides takes the larger one and scrolls, never over its button', () => {
  assert.deepEqual(place(button(300), { width: 180, height: 900 }, view), { left: 300, top: 334, maxHeight: 458 });
  assert.deepEqual(place(button(500), { width: 180, height: 900 }, view), { left: 300, bottom: 306, maxHeight: 486 });
});

test('a popover stays inside the window and can end where its button ends', () => {
  assert.equal(place(button(100, 900), { width: 180, height: 70 }, view).left, 812);
  assert.equal(place(button(100, 500), { width: 340, height: 70 }, view, 'end').left, 240);
  assert.equal(place(button(100, 10), { width: 340, height: 70 }, view, 'end').left, 8);
});
