import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DictationKey, HOLD_MS } from '../src/renderer/logic/dictation-key.ts';
import { checkDictationKey, matchesCombo, pressedCombo } from '../src/renderer/logic/keys.ts';

test('shortcuts follow the letter, and the place of the key in a layout without Latin letters', () => {
  const press = (key: string, code: string, mods = {}) => ({ key, code, metaKey: false, ctrlKey: true, altKey: false, shiftKey: false, ...mods });
  assert.ok(matchesCombo('mod+k', press('k', 'KeyK')));
  assert.ok(matchesCombo('mod+shift+s', press('S', 'KeyS', { ctrlKey: false, metaKey: true, shiftKey: true })));
  assert.ok(!matchesCombo('mod+k', press('k', 'KeyK', { ctrlKey: false })));
  assert.ok(!matchesCombo('mod+shift+s', press('s', 'KeyS')), 'without Shift');
  assert.ok(!matchesCombo('mod+s', press('S', 'KeyS', { shiftKey: true })), 'Shift makes another shortcut');
  assert.ok(matchesCombo('mod+k', press('л', 'KeyK')), 'Russian');
  assert.ok(matchesCombo('mod+,', press('б', 'Comma')), 'Russian');
  assert.ok(!matchesCombo('mod+k', press('t', 'KeyK')), 'Dvorak');
  assert.ok(!matchesCombo('mod+s', press('Ś', 'KeyS', { altKey: true })), 'AltGr types a letter');
  assert.ok(matchesCombo('escape', press('Escape', 'Escape', { ctrlKey: false })));
});

test('a pressed shortcut is written so that it matches itself', () => {
  const press = (key: string, code: string, mods = {}) => ({ key, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...mods });
  for (const [e, combo] of [
    [press('M', 'KeyM', { metaKey: true, shiftKey: true }), 'mod+shift+m'],
    [press('Ь', 'KeyM', { ctrlKey: true, shiftKey: true }), 'mod+shift+m'],
    [press('d', 'KeyD', { ctrlKey: true }), 'mod+d'],
    [press('F5', 'F5'), 'f5'],
  ] as const) {
    assert.equal(pressedCombo(e), combo);
    assert.ok(matchesCombo(combo, e));
    assert.equal(checkDictationKey(combo, [], true), 'ok');
  }
  assert.equal(pressedCombo(press('Shift', 'ShiftLeft', { shiftKey: true })), null, 'only a modifier so far');
});

test('dictation takes no typed text and no shortcut in use', () => {
  for (const combo of ['a', 'shift+a', ' ', 'enter', 'mod+alt+a', 'mod+,', 'f13', '']) assert.equal(checkDictationKey(combo, [], true), 'unusable', combo);
  assert.equal(checkDictationKey('mod+k', ['mod+k'], true), 'taken');
  assert.equal(checkDictationKey('mod+c', [], true), 'taken');
  assert.ok(!matchesCombo('', { key: 'a', code: 'KeyA', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false }), 'none set');
});

test('modifiers on their own are taken where they do nothing else', () => {
  for (const combo of ['metaright', 'altright', 'metaleft', 'altleft']) {
    assert.equal(checkDictationKey(combo, [], true), 'ok', combo);
    assert.equal(checkDictationKey(combo, [], false), 'unusable', combo);
  }
  assert.equal(checkDictationKey('controlright', [], false), 'ok');
  assert.equal(checkDictationKey('shiftright', [], true), 'unusable');
});

/** A key with a clock of its own; `log` holds what it did. */
function dictation(combo: string) {
  const log: string[] = [];
  let on = false;
  let time = 0;
  let timer: { at: number; run: () => void } | null = null;
  const key = new DictationKey({
    combo: () => combo,
    recording: () => on,
    start: () => { on = true; log.push('start'); },
    stop: () => { on = false; log.push('stop'); },
    cancel: () => { on = false; log.push('cancel'); },
    now: () => time,
    after: (ms, run) => {
      timer = { at: time + ms, run };
      return () => { timer = null; };
    },
  });
  const press = (name: string, code: string, mods = {}) => key.down({ key: name, code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, repeat: false, ...mods });
  return {
    key, log, press,
    cmd: () => press('Meta', 'MetaRight', { metaKey: true }),
    release: (code = 'MetaRight') => key.up({ code }),
    wait: (ms: number) => {
      time += ms;
      const due = timer;
      if (due && due.at <= time) { timer = null; due.run(); }
    },
  };
}

test('a short press of the right ⌘ turns the recording on, the next one off', () => {
  const d = dictation('metaright');
  d.cmd();
  assert.deepEqual(d.log, [], 'not before it is let go: it may start a shortcut');
  d.wait(100);
  d.release();
  assert.deepEqual(d.log, ['start']);
  d.wait(5000);
  d.cmd();
  d.wait(HOLD_MS * 2);
  d.release();
  assert.deepEqual(d.log, ['start', 'stop'], 'however long the second press is');
});

test('held, it records until it is let go', () => {
  const d = dictation('metaright');
  d.cmd();
  d.wait(HOLD_MS);
  assert.deepEqual(d.log, ['start']);
  d.wait(4000);
  d.release();
  assert.deepEqual(d.log, ['start', 'stop']);
});

test('with another key or a click it is not dictation', () => {
  const d = dictation('metaright');
  d.cmd();
  d.press('c', 'KeyC', { metaKey: true });
  d.wait(HOLD_MS);
  d.release();
  d.cmd();
  d.key.other();
  d.release();
  d.press('Meta', 'MetaLeft', { metaKey: true });
  d.release('MetaLeft');
  d.press('Meta', 'MetaRight', { metaKey: true, shiftKey: true });
  d.release();
  assert.deepEqual(d.log, []);
  d.cmd();
  d.wait(HOLD_MS);
  d.press('c', 'KeyC', { metaKey: true });
  d.release();
  assert.deepEqual(d.log, ['start', 'cancel'], 'a shortcut after a pause takes the recording back');
});

test('a shortcut during a recording leaves it on, and Esc is left to itself', () => {
  const d = dictation('metaright');
  d.cmd();
  d.release();
  d.cmd();
  d.press('c', 'KeyC', { metaKey: true });
  d.release();
  assert.deepEqual(d.log, ['start']);
  const held = dictation('metaright');
  held.cmd();
  held.wait(HOLD_MS);
  held.press('Escape', 'Escape', { metaKey: true });
  assert.deepEqual(held.log, ['start']);
});

test('a window that loses the keyboard ends what is held', () => {
  const d = dictation('metaright');
  d.cmd();
  d.key.blur();
  d.wait(HOLD_MS);
  assert.deepEqual(d.log, [], '⌘Tab');
  d.cmd();
  d.wait(HOLD_MS);
  d.key.blur();
  assert.deepEqual(d.log, ['start', 'stop']);
});

test('a shortcut starts at once and can be held too', () => {
  const d = dictation('mod+shift+m');
  const mods = { metaKey: true, shiftKey: true };
  assert.equal(d.press('M', 'KeyM', mods), true);
  assert.deepEqual(d.log, ['start']);
  assert.equal(d.press('M', 'KeyM', { ...mods, repeat: true }), true);
  d.wait(100);
  d.release('MetaRight');
  assert.deepEqual(d.log, ['start'], 'a short press leaves it on');
  d.press('M', 'KeyM', mods);
  d.release('KeyM');
  assert.deepEqual(d.log, ['start', 'stop']);
  d.press('M', 'KeyM', mods);
  d.wait(HOLD_MS);
  d.release('ShiftLeft');
  assert.deepEqual(d.log, ['start', 'stop', 'start', 'stop']);
});
