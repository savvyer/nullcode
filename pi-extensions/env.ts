/** Environment the app always sets for pi (src/main/pi/launch.ts `buildPiEnv`). */
import { SESSIONS_DIR_ENV, WORKTREES_DIR_ENV } from '../src/shared/session-data.ts';

/**
 * A variable the app sets; its absence is a launch bug.
 * @param name Variable name.
 */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

/** `<userData>/sessions` (src/shared/session-data.ts). */
export const sessionsDirFromEnv = (): string => requireEnv(SESSIONS_DIR_ENV);

/** `<userData>/worktrees` (src/main/worktrees.ts). */
export const worktreesDirFromEnv = (): string => requireEnv(WORKTREES_DIR_ENV);
