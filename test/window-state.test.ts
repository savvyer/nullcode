/** Window size and position across launches. */
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { loadWindowState, parseWindowState, restoreState, saveWindowState, type WindowState } from '../src/main/window-state.ts';
import { tempDir } from './helpers/temp.ts';

const tmp = await tempDir('nullcode-window-');
const screenA = { x: 0, y: 25, width: 1920, height: 1055 };
const screenB = { x: 1920, y: 0, width: 1440, height: 900 };
const state: WindowState = { bounds: { x: 100, y: 120, width: 1200, height: 800 }, maximized: false };

test('window state: saved bounds round-trip; a missing or corrupt file means maximized', async () => {
  const file = path.join(tmp, 'window.json');
  assert.equal(loadWindowState(file), null);
  saveWindowState(file, state);
  assert.deepEqual(loadWindowState(file), state);
  await writeFile(file, '{not json');
  assert.equal(loadWindowState(file), null);
  assert.equal(parseWindowState({ bounds: { x: 1, y: 2, width: 'w', height: 3 }, maximized: false }), null);
  assert.equal(parseWindowState({ bounds: state.bounds }), null);
  assert.deepEqual(parseWindowState({ bounds: { x: 1.4, y: 2.6, width: 800, height: 600 }, maximized: true }), { bounds: { x: 1, y: 3, width: 800, height: 600 }, maximized: true });
});

test('window state: restores bounds only when the title bar is on a display', () => {
  assert.equal(restoreState(null, [screenA]), null);
  assert.deepEqual(restoreState(state, [screenA]), state);
  const onSecond: WindowState = { bounds: { x: 2000, y: 50, width: 1000, height: 700 }, maximized: true };
  assert.deepEqual(restoreState(onSecond, [screenA, screenB]), onSecond);
  assert.equal(restoreState(onSecond, [screenA]), null, 'second monitor unplugged');
  assert.equal(restoreState({ ...state, bounds: { ...state.bounds, y: -400 } }, [screenA]), null, 'title bar above the screen');
  assert.equal(restoreState({ ...state, bounds: { ...state.bounds, x: 1850 } }, [screenA]), null, 'only a sliver on screen');
  assert.equal(restoreState({ ...state, bounds: { ...state.bounds, width: 300 } }, [screenA]), null, 'smaller than the minimum');
});
