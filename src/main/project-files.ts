/** Which of the resources pi finds may reach the agent (rule: src/main/pi/AGENTS.md). Also used by pi's extensions. */
import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPathInside, samePath } from './fs-util.ts';

/**
 * The top of the repository `cwd` is in, else `cwd`. A home folder kept in git does not count: it
 * would make every folder in it part of one project.
 */
function projectRoot(cwd: string): string {
  const home = realpathSync(os.homedir());
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (dir !== cwd && samePath(dir, home)) return cwd;
    if (existsSync(path.join(dir, '.git'))) return dir;
    if (dir === path.dirname(dir)) return cwd;
  }
}

/**
 * pi reads AGENTS.md in every folder above the project, the home folder included, and, outside a
 * repository, their `.agents/skills`; it has no setting for either. A skill the project's own
 * settings name elsewhere stays.
 */
export function projectFiles(cwd: string, agentDir: string): { context(file: string): boolean; skill(file: string): boolean } {
  const root = projectRoot(cwd);
  const roots = [root, agentDir];
  const shared = [os.homedir()];
  for (let dir = root; dir !== path.dirname(dir); dir = path.dirname(dir)) shared.push(path.dirname(dir));
  const own = (file: string) => roots.some((root) => isPathInside(root, file));
  return { context: own, skill: (file) => own(file) || !shared.some((dir) => isPathInside(path.join(dir, '.agents', 'skills'), file)) };
}
