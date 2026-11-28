/**
 * Window size and position across launches (`<userData>/window.json`; no `electron` import).
 *
 * The first launch, and a launch whose saved bounds no longer fit any display (a monitor was
 * unplugged), opens maximized: the whole work area, not full screen. A window that was full
 * screen also comes back maximized.
 */
import { readFileSync, writeFileSync } from 'node:fs';

export interface Rect { x: number; y: number; width: number; height: number }

/** What is saved: the normal (unmaximized) bounds and whether the window was maximized. */
export interface WindowState { bounds: Rect; maximized: boolean }

/** Smallest window, also the least of it that must lie on a display to restore the bounds. */
export const MIN_SIZE = { width: 720, height: 480 } as const;

function isRect(v: unknown): v is Rect {
  if (typeof v !== 'object' || v === null) return false;
  const r = v as Record<string, unknown>;
  return [r['x'], r['y'], r['width'], r['height']].every((n) => typeof n === 'number' && Number.isFinite(n));
}

/**
 * Validates a parsed `window.json`.
 * @param raw Parsed JSON.
 * @returns The state, or null when it is malformed.
 */
export function parseWindowState(raw: unknown): WindowState | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isRect(r['bounds']) || typeof r['maximized'] !== 'boolean') return null;
  const { x, y, width, height } = r['bounds'];
  return { bounds: { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) }, maximized: r['maximized'] };
}

/**
 * Picks how to open the window.
 * @param saved The saved state, or null.
 * @param workAreas Work areas of the current displays.
 * @returns Bounds to restore (with `maximized`), or null to open maximized at the default size.
 */
export function restoreState(saved: WindowState | null, workAreas: Rect[]): WindowState | null {
  if (!saved) return null;
  const b = saved.bounds;
  if (b.width < MIN_SIZE.width || b.height < MIN_SIZE.height) return null;
  // The top edge (title bar) must be on some display, with enough of the window to grab it.
  const onScreen = workAreas.some((a) => b.y >= a.y && b.y < a.y + a.height
    && Math.min(b.x + b.width, a.x + a.width) - Math.max(b.x, a.x) >= Math.min(200, b.width));
  return onScreen ? saved : null;
}

/** Reads the saved state; null when the file is missing or malformed. */
export function loadWindowState(file: string): WindowState | null {
  try {
    return parseWindowState(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    // Missing or corrupt: open maximized.
    return null;
  }
}

/** Saves synchronously: it runs while the window closes, right before the app may quit. */
export function saveWindowState(file: string, state: WindowState): void {
  try {
    writeFileSync(file, JSON.stringify(state), { mode: 0o600 });
  } catch {
    // Best effort: the next launch opens maximized.
  }
}
