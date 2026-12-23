import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchesCombo } from '../src/renderer/logic/keys.ts';

test('shortcuts follow the letter, and the place of the key in a layout without Latin letters', () => {
  const press = (key: string, code: string, mods = {}) => ({ key, code, metaKey: false, ctrlKey: true, altKey: false, ...mods });
  assert.ok(matchesCombo('mod+k', press('k', 'KeyK')));
  assert.ok(matchesCombo('mod+s', press('S', 'KeyS', { ctrlKey: false, metaKey: true })));
  assert.ok(!matchesCombo('mod+k', press('k', 'KeyK', { ctrlKey: false })));
  assert.ok(matchesCombo('mod+k', press('л', 'KeyK')), 'Russian');
  assert.ok(matchesCombo('mod+,', press('б', 'Comma')), 'Russian');
  assert.ok(!matchesCombo('mod+k', press('t', 'KeyK')), 'Dvorak');
  assert.ok(!matchesCombo('mod+s', press('Ś', 'KeyS', { altKey: true })), 'AltGr types a letter');
  assert.ok(matchesCombo('escape', press('Escape', 'Escape', { ctrlKey: false })));
});
